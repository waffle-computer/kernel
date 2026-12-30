import type { AudioDataLike, NativeCodecLike, VideoFrameLike } from "./codecs.js"
import {
  MEDIA_ERRNO,
  MEDIA_LIMITS,
  MediaChunkType,
  MediaCodecKind,
  RetryDisposition,
} from "./protocol.js"

/** Lifecycle state of one codec slot inside `MediaSlotTable`. */
export const MediaCodecState = Object.freeze({
  UNCONFIGURED: "unconfigured",
  CONFIGURED: "configured",
  FLUSHING: "flushing",
  FAULTED: "faulted",
  CLOSED: "closed",
} as const)
export type MediaCodecState = (typeof MediaCodecState)[keyof typeof MediaCodecState]

/** One held decoded output (`VideoFrame` or `AudioData`) pinned until closed and arena-released. */
export interface PinnedOutputRecord {
  readonly outputId: number
  readonly kind: "video" | "audio"
  readonly resource: VideoFrameLike | AudioDataLike
  /** Its share of the decoder's limit: 1 for a video frame, bytes for sound. */
  readonly cost: number
  closed: boolean
  activeCopies: number
  closeOnCopyFinish: boolean
  readonly pinnedRanges: Set<string>
}

interface PendingReadRequest {
  readonly requestId: number
  readonly outputId: number
  readonly slotId: number
  readonly generation: number
  readonly rangeKey: string
  cancelled: boolean
}

interface PendingFlushRequest {
  readonly requestId: number
  readonly epoch: number
  failedErrno: number | undefined
  flushResolved: boolean
}

interface PendingConfigureRequest {
  readonly requestId: number
  readonly epoch: number
  cancelled: boolean
}

interface QueuedEncodedOutput {
  readonly bytes: Uint8Array
  readonly chunkType: "key" | "delta"
  readonly timestamp: number
  readonly duration: number | null
  readonly decoderConfigDescription?: string
  readonly releaseCredit: () => void
}

interface RefusedWork {
  readonly input?: boolean
  /** Size of the smallest upload. */
  readonly uploadBytes?: number
  /** Size of the smallest `READ_FRAME`. */
  readonly readBytes?: number
}

/** Room for the work of a codec outside its own limits. */
export interface SharedRoom {
  readonly stagingBytes: number
  hasDownloadRoom(bytes: number): boolean
}

const NOTHING_REFUSED: RefusedWork = {}

export interface MediaCodecSlot {
  readonly id: number
  readonly connectionKey: string
  readonly kind: MediaCodecKind
  state: MediaCodecState
  codecEpoch: number
  instanceEpoch: number
  instance: NativeCodecLike | undefined
  needsKeyFrame: boolean
  /**
   * What got `EAGAIN` since the last notice. Several threads may wait, and the service can't tell
   * them apart, so only a notice or a reset clears these, never a command that is taken.
   */
  refused: RefusedWork
  readonly maxHeldOutputs: number
  readonly maxInFlight: number
  nextOutputId: number
  readonly liveOutputs: Map<number, PinnedOutputRecord>
  readonly pinnedOutputs: Set<PinnedOutputRecord>
  /** Sum of `cost` over the outputs that aren't closed. */
  openOutputCost: number
  readonly publishedEncodedRanges: Set<string>
  readonly pendingReads: Map<number, PendingReadRequest>
  pendingFlush: PendingFlushRequest | undefined
  pendingConfigure: PendingConfigureRequest | undefined
  readonly queuedEncoded: QueuedEncodedOutput[]
}

export type CodecAdmissionResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly errno: number; readonly retryDisposition: RetryDisposition }

export interface MediaSlotTableOptions {
  readonly bounded?: boolean
  readonly maxCodecsPerConnection?: number
  readonly maxCodecsRuntime?: number
  readonly maxPendingProbesPerConnection?: number
  readonly maxPendingProbesRuntime?: number
}

export function rangeKeyOf(slotId: number, generation: number): string {
  return `${slotId}:${generation}`
}

/** Reads the live browser WebCodecs queue depth for continuous input admission. */
function browserQueueSizeOf(slot: MediaCodecSlot): number {
  const instance = slot.instance
  if (!instance) return 0
  const isDecoder =
    slot.kind === MediaCodecKind.VIDEO_DECODER || slot.kind === MediaCodecKind.AUDIO_DECODER
  const size = isDecoder ? instance.decodeQueueSize : instance.encodeQueueSize
  return typeof size === "number" && size >= 0 ? size : 0
}

function hasInputRoom(slot: MediaCodecSlot, availableStagingBytes = 1): boolean {
  return (
    slot.pinnedOutputs.size < slot.maxHeldOutputs &&
    browserQueueSizeOf(slot) < slot.maxInFlight &&
    availableStagingBytes > 0
  )
}

/**
 * Service-side codec slot table enforcing:
 * - codec instance caps (16 per connection / 32 runtime-wide)
 * - pending probe caps (16 per connection / 32 runtime-wide)
 * - no new input while `maxHeldOutputs` (4 bounded / 8 unbounded) or more outputs are pinned
 *   (`writing` + `reading` + live unclosed), counted across `RESET` and reconfigure. Input the
 *   decoder already took still delivers every output, so the pinned count can pass the limit.
 * - `maxNativeOutputs` video frames or `maxNativeAudioBytes` of sound open in one decoder, whatever
 *   the program and the decoder do
 * - continuous `maxInFlight` admission governed live by `decodeQueueSize`/`encodeQueueSize`
 * - fresh codec instance per `CODEC_CONFIGURE` with `codecEpoch` tagging
 */
export class MediaSlotTable {
  readonly bounded: boolean
  readonly maxCodecsPerConnection: number
  readonly maxCodecsRuntime: number
  readonly maxPendingProbesPerConnection: number
  readonly maxPendingProbesRuntime: number

  readonly #slotsByConn = new Map<string, Map<number, MediaCodecSlot>>()
  readonly #nextCodecIdByConn = new Map<string, number>()
  readonly #pendingProbesByConn = new Map<string, number>()
  /** Connections whose last probe got `EAGAIN` and that don't know yet that there is room again. */
  readonly #probeRefused = new Set<string>()
  #totalCodecs = 0
  #totalPendingProbes = 0

  constructor(options: MediaSlotTableOptions = {}) {
    this.bounded = options.bounded ?? false
    this.maxCodecsPerConnection =
      options.maxCodecsPerConnection ?? MEDIA_LIMITS.maxCodecsPerConnection
    this.maxCodecsRuntime = options.maxCodecsRuntime ?? MEDIA_LIMITS.maxCodecsRuntime
    this.maxPendingProbesPerConnection =
      options.maxPendingProbesPerConnection ?? MEDIA_LIMITS.maxPendingProbesPerConnection
    this.maxPendingProbesRuntime =
      options.maxPendingProbesRuntime ?? MEDIA_LIMITS.maxPendingProbesRuntime
  }

  get totalCodecs(): number {
    return this.#totalCodecs
  }

  get totalPendingProbes(): number {
    return this.#totalPendingProbes
  }

  connectionCodecCount(connectionKey: string): number {
    return this.#slotsByConn.get(connectionKey)?.size ?? 0
  }

  connectionPendingProbes(connectionKey: string): number {
    return this.#pendingProbesByConn.get(connectionKey) ?? 0
  }

  canAllocateCodec(connectionKey: string): boolean {
    if (this.#totalCodecs >= this.maxCodecsRuntime) return false
    return this.connectionCodecCount(connectionKey) < this.maxCodecsPerConnection
  }

  #hasProbeRoom(connectionKey: string): boolean {
    if (this.#totalPendingProbes >= this.maxPendingProbesRuntime) return false
    return this.connectionPendingProbes(connectionKey) < this.maxPendingProbesPerConnection
  }

  tryBeginProbe(connectionKey: string): boolean {
    if (!this.#hasProbeRoom(connectionKey)) {
      this.#probeRefused.add(connectionKey)
      return false
    }
    const current = this.connectionPendingProbes(connectionKey)
    this.#pendingProbesByConn.set(connectionKey, current + 1)
    this.#totalPendingProbes++
    return true
  }

  /** True once after refused probes, as soon as the connection can start one. */
  takeProbeReady(connectionKey: string): boolean {
    return this.#hasProbeRoom(connectionKey) && this.#probeRefused.delete(connectionKey)
  }

  endProbe(connectionKey: string): void {
    const current = this.#pendingProbesByConn.get(connectionKey) ?? 0
    if (current <= 0) return
    if (current === 1) this.#pendingProbesByConn.delete(connectionKey)
    else this.#pendingProbesByConn.set(connectionKey, current - 1)
    this.#totalPendingProbes = Math.max(0, this.#totalPendingProbes - 1)
  }

  allocateSlot(
    connectionKey: string,
    kind: MediaCodecKind,
    requestedMaxInFlight?: number,
  ): MediaCodecSlot | undefined {
    if (!this.canAllocateCodec(connectionKey)) return undefined
    let connSlots = this.#slotsByConn.get(connectionKey)
    if (!connSlots) {
      connSlots = new Map()
      this.#slotsByConn.set(connectionKey, connSlots)
    }
    const id = this.#nextCodecIdByConn.get(connectionKey) ?? 1
    this.#nextCodecIdByConn.set(connectionKey, id + 1)

    const maxHeldOutputs = this.bounded
      ? MEDIA_LIMITS.maxHeldOutputsBounded
      : MEDIA_LIMITS.maxHeldOutputsUnbounded
    const maxInFlightCap = this.bounded
      ? MEDIA_LIMITS.maxInFlightBoundedCap
      : MEDIA_LIMITS.maxHeldOutputsUnbounded
    let maxInFlight: number = maxHeldOutputs
    if (
      requestedMaxInFlight !== undefined &&
      Number.isInteger(requestedMaxInFlight) &&
      requestedMaxInFlight >= 1
    ) {
      maxInFlight = Math.min(requestedMaxInFlight, maxInFlightCap)
    }

    const slot: MediaCodecSlot = {
      id,
      connectionKey,
      kind,
      state: MediaCodecState.UNCONFIGURED,
      codecEpoch: 1,
      instanceEpoch: 0,
      instance: undefined,
      needsKeyFrame: kind === MediaCodecKind.VIDEO_DECODER,
      refused: NOTHING_REFUSED,
      maxHeldOutputs,
      maxInFlight,
      nextOutputId: 1,
      liveOutputs: new Map(),
      pinnedOutputs: new Set(),
      openOutputCost: 0,
      publishedEncodedRanges: new Set(),
      pendingReads: new Map(),
      pendingFlush: undefined,
      pendingConfigure: undefined,
      queuedEncoded: [],
    }
    connSlots.set(id, slot)
    this.#totalCodecs++
    return slot
  }

  getSlot(connectionKey: string, codecId: number): MediaCodecSlot | undefined {
    return this.#slotsByConn.get(connectionKey)?.get(codecId)
  }

  connectionSlots(connectionKey: string): readonly MediaCodecSlot[] {
    const connSlots = this.#slotsByConn.get(connectionKey)
    return connSlots ? Array.from(connSlots.values()) : []
  }

  /**
   * Single input admission gate used by `SUBMIT_CHUNK`, `SUBMIT_FRAME`, and final
   * `UPLOAD_FRAME_STRIP(..., final: true)`.
   */
  admitCodecInput(
    slot: MediaCodecSlot,
    reapReleasedRanges?: (slot: MediaCodecSlot) => void,
    chunkType?: MediaChunkType,
    availableStagingBytes?: number,
  ): CodecAdmissionResult {
    if (reapReleasedRanges) reapReleasedRanges(slot)
    if (slot.state === MediaCodecState.FLUSHING) {
      return {
        ok: false,
        errno: MEDIA_ERRNO.busy,
        retryDisposition: RetryDisposition.RETRY_AFTER_DRAIN,
      }
    }
    if (slot.state === MediaCodecState.FAULTED) {
      return {
        ok: false,
        errno: MEDIA_ERRNO.io,
        retryDisposition: RetryDisposition.PERMANENT,
      }
    }
    if (slot.state !== MediaCodecState.CONFIGURED || !slot.instance) {
      return {
        ok: false,
        errno: MEDIA_ERRNO.invalid,
        retryDisposition: RetryDisposition.RECONFIGURE_REQUIRED,
      }
    }
    if (
      slot.kind === MediaCodecKind.VIDEO_DECODER &&
      slot.needsKeyFrame &&
      chunkType !== MediaChunkType.KEY
    ) {
      return {
        ok: false,
        errno: MEDIA_ERRNO.invalid,
        retryDisposition: RetryDisposition.NONE,
      }
    }
    if (!hasInputRoom(slot, availableStagingBytes)) {
      slot.refused = { ...slot.refused, input: true }
      return {
        ok: false,
        errno: MEDIA_ERRNO.again,
        retryDisposition: RetryDisposition.RETRY_AFTER_DRAIN,
      }
    }
    return { ok: true }
  }

  /** Remembers an upload that found the shared memory full. */
  refuseUpload(slot: MediaCodecSlot, bytes: number): void {
    const uploadBytes = Math.min(slot.refused.uploadBytes ?? bytes, bytes)
    slot.refused = { ...slot.refused, uploadBytes }
  }

  /** Remembers a `READ_FRAME` that found the download arena full. */
  refuseRead(slot: MediaCodecSlot, bytes: number): void {
    const readBytes = Math.min(slot.refused.readBytes ?? bytes, bytes)
    slot.refused = { ...slot.refused, readBytes }
  }

  /**
   * True once after refused work, as soon as the codec can take some of it. The service asks this
   * for every codec in every turn, so nothing that frees room has to report it.
   */
  takeReady(slot: MediaCodecSlot, room: SharedRoom): boolean {
    const { input, uploadBytes, readBytes } = slot.refused
    const configured = slot.state === MediaCodecState.CONFIGURED
    const inputReady = configured && input && hasInputRoom(slot, room.stagingBytes)
    const uploadReady = configured && uploadBytes !== undefined && uploadBytes <= room.stagingBytes
    const readReady = readBytes !== undefined && room.hasDownloadRoom(readBytes)
    if (!inputReady && !uploadReady && !readReady) return false
    slot.refused = {
      input: input && !inputReady,
      uploadBytes: uploadReady ? undefined : uploadBytes,
      readBytes: readReady ? undefined : readBytes,
    }
    return true
  }

  /** Whether the decoder may have one more output of this cost open. */
  hasNativeOutputRoom(slot: MediaCodecSlot, cost: number): boolean {
    const limit =
      slot.kind === MediaCodecKind.VIDEO_DECODER
        ? MEDIA_LIMITS.maxNativeOutputs
        : MEDIA_LIMITS.maxNativeAudioBytes
    return slot.openOutputCost + cost <= limit
  }

  /**
   * Pins one newly emitted decoded `VideoFrame` or `AudioData`, also past `maxHeldOutputs`: the
   * limit only refuses input. Counting input that has no output yet could not replace this. A
   * decoder that reorders frames may give its next output only after more input, so a program that
   * keeps a frame until then would wait for ever.
   */
  pinDecodedOutput(
    slot: MediaCodecSlot,
    kind: "video" | "audio",
    resource: VideoFrameLike | AudioDataLike,
    cost: number,
  ): PinnedOutputRecord {
    const outputId = slot.nextOutputId++
    const record: PinnedOutputRecord = {
      outputId,
      kind,
      resource,
      cost,
      closed: false,
      activeCopies: 0,
      closeOnCopyFinish: false,
      pinnedRanges: new Set(),
    }
    slot.liveOutputs.set(outputId, record)
    slot.pinnedOutputs.add(record)
    slot.openOutputCost += cost
    return record
  }

  /** Closes a live output if unpinned, or schedules immediate close when its `copyTo` finishes. */
  releaseLiveOutput(slot: MediaCodecSlot, outputId: number): boolean {
    const record = slot.liveOutputs.get(outputId)
    if (!record) return false
    slot.liveOutputs.delete(outputId)
    if (record.activeCopies > 0) {
      record.closeOnCopyFinish = true
      return true
    }
    this.#closeRecordResource(slot, record)
    return true
  }

  /** Called after a `copyTo` settles and decrements `activeCopies`. */
  finishOutputCopy(slot: MediaCodecSlot, record: PinnedOutputRecord, shouldClose: boolean): void {
    if (shouldClose) record.closeOnCopyFinish = true
    record.activeCopies = Math.max(0, record.activeCopies - 1)
    if (record.closeOnCopyFinish && record.activeCopies === 0) {
      slot.liveOutputs.delete(record.outputId)
      this.#closeRecordResource(slot, record)
      return
    }
    this.prunePinnedRecord(slot, record)
  }

  /** Removes a released `downloadArena` range key from all pinned outputs and encoded chunks on `slot`. */
  releaseRangeKey(slot: MediaCodecSlot, rangeKey: string): void {
    slot.publishedEncodedRanges.delete(rangeKey)
    for (const record of Array.from(slot.pinnedOutputs)) {
      if (!record.pinnedRanges.delete(rangeKey)) continue
      this.prunePinnedRecord(slot, record)
    }
  }

  /** Drops `record` from `pinnedOutputs` only once `.close()`, active copies, and ranges all end. */
  prunePinnedRecord(slot: MediaCodecSlot, record: PinnedOutputRecord): void {
    if (record.closed && record.activeCopies === 0 && record.pinnedRanges.size === 0) {
      slot.pinnedOutputs.delete(record)
    }
  }

  /** Closes all unpinned live outputs on `slot`; marks pinned ones `closeOnCopyFinish = true`. */
  closeAllUnpinnedOutputs(slot: MediaCodecSlot): void {
    for (const record of Array.from(slot.liveOutputs.values())) {
      slot.liveOutputs.delete(record.outputId)
      if (record.activeCopies > 0) {
        record.closeOnCopyFinish = true
        continue
      }
      this.#closeRecordResource(slot, record)
    }
  }

  /** Releases all queued unpublished encoded chunks on `slot`, freeing their staging credit. */
  dropQueuedEncoded(slot: MediaCodecSlot): void {
    const queued = slot.queuedEncoded.splice(0)
    for (const item of queued) item.releaseCredit()
  }

  /** Closes the native codec instance on `slot` (ignoring already-closed errors). */
  closeNativeInstance(slot: MediaCodecSlot): void {
    const instance = slot.instance
    slot.instance = undefined
    if (!instance) return
    try {
      instance.ondequeue = null
    } catch {
      /* Ignore setter errors on already-closed native codecs. */
    }
    safeCloseResource(instance)
  }

  /**
   * Transitions `slot` across a `RESET` epoch boundary:
   * - increments `codecEpoch`
   * - closes old WebCodecs instance (`instance = undefined`)
   * - transitions state to `unconfigured`
   * - closes unpinned live outputs while keeping `writing`/`reading` outputs counted in `pinnedOutputs`
   * - returns every invalidated pending `requestId` to complete with `-ECANCELED` before `RESET_DONE`
   */
  resetSlot(
    slot: MediaCodecSlot,
    invalidateReadyRange: (slotId: number, generation: number) => boolean,
  ): number[] {
    const cancelledRequests: number[] = []
    slot.codecEpoch++
    this.closeNativeInstance(slot)
    slot.state = MediaCodecState.UNCONFIGURED
    slot.needsKeyFrame = slot.kind === MediaCodecKind.VIDEO_DECODER
    slot.refused = NOTHING_REFUSED
    this.closeAllUnpinnedOutputs(slot)
    this.dropQueuedEncoded(slot)

    if (slot.pendingConfigure && !slot.pendingConfigure.cancelled) {
      slot.pendingConfigure.cancelled = true
      cancelledRequests.push(slot.pendingConfigure.requestId)
      slot.pendingConfigure = undefined
    }
    if (slot.pendingFlush) {
      cancelledRequests.push(slot.pendingFlush.requestId)
      slot.pendingFlush = undefined
    }
    for (const read of slot.pendingReads.values()) {
      if (read.cancelled) continue
      read.cancelled = true
      cancelledRequests.push(read.requestId)
    }
    for (const key of Array.from(slot.publishedEncodedRanges)) {
      const [slotStr, genStr] = key.split(":")
      if (!invalidateReadyRange(Number(slotStr), Number(genStr))) continue
      slot.publishedEncodedRanges.delete(key)
    }
    for (const record of Array.from(slot.pinnedOutputs)) {
      for (const key of Array.from(record.pinnedRanges)) {
        const [slotStr, genStr] = key.split(":")
        const slotId = Number(slotStr)
        const generation = Number(genStr)
        if (!invalidateReadyRange(slotId, generation)) continue
        record.pinnedRanges.delete(key)
      }
      this.prunePinnedRecord(slot, record)
    }
    return cancelledRequests
  }

  /** Permanently removes `slot` from the table and releases its codec quota. */
  closeSlot(
    slot: MediaCodecSlot,
    invalidateReadyRange: (slotId: number, generation: number) => boolean,
  ): number[] {
    const cancelled = this.resetSlot(slot, invalidateReadyRange)
    slot.state = MediaCodecState.CLOSED
    const connSlots = this.#slotsByConn.get(slot.connectionKey)
    if (connSlots?.delete(slot.id)) {
      this.#totalCodecs = Math.max(0, this.#totalCodecs - 1)
      if (connSlots.size === 0) this.#slotsByConn.delete(slot.connectionKey)
    }
    return cancelled
  }

  /** Drops all slots and pending probes associated with a retired connection. */
  retireConnection(
    connectionKey: string,
    invalidateReadyRange: (slotId: number, generation: number) => boolean,
  ): void {
    const slots = this.connectionSlots(connectionKey)
    for (const slot of slots) this.closeSlot(slot, invalidateReadyRange)
    this.#probeRefused.delete(connectionKey)
    const probes = this.#pendingProbesByConn.get(connectionKey) ?? 0
    if (probes > 0) {
      this.#pendingProbesByConn.delete(connectionKey)
      this.#totalPendingProbes = Math.max(0, this.#totalPendingProbes - probes)
    }
  }

  #closeRecordResource(slot: MediaCodecSlot, record: PinnedOutputRecord): void {
    if (!record.closed) {
      record.closed = true
      slot.openOutputCost -= record.cost
      safeCloseResource(record.resource)
    }
    this.prunePinnedRecord(slot, record)
  }
}

export function safeCloseResource(resource: { close(): void }): void {
  try {
    resource.close()
  } catch {
    /* Ignore double-close or already-closed errors on native WebCodecs objects. */
  }
}
