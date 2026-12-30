import {
  OpenControl,
  OpenStatus,
  RECORD_RING_HEADER_BYTES,
  RING_WAKE_CELL,
} from "../display/protocol.js"
import { ServiceRun, type ServiceAccess } from "../display/service-readers.js"
import {
  GPU_COMMAND_HEADER_BYTES,
  GPU_COMPLETION_HEADER_BYTES,
} from "../display/generated/graphics-layout.js"
import { ConnectionAccess } from "../gpu/access.js"
import { GPU_TERMINAL, GpuProtocolError, GpuResourceError } from "../gpu/protocol.js"
import { RecordRing, RingResultKind, type RingWriter } from "../gpu/ring.js"
import { LogicalReader } from "../gpu/transport.js"
import { atomicsLoad, atomicsNotify, atomicsStore } from "../../proc/intrinsics.js"
import { atomicsWaitAsyncFor } from "../../proc/intrinsics/host.js"
import { MediaArena } from "./arena.js"
import { defaultCodecEnvironment, type MediaCodecEnvironment } from "./codecs.js"
import { PartitionedMediaCredit, type MediaCreditSnapshot } from "./credit.js"
import {
  MEDIA_ERRNO,
  MEDIA_LIMITS,
  MediaArenaRole,
  MediaCommandOpcode,
  MediaReplyOpcode,
  MediaServiceMessageType,
  RetryDisposition,
  type SharedMediaBacking,
} from "./protocol.js"
import { MediaSlotTable, rangeKeyOf, type MediaCodecSlot } from "./slots.js"
import {
  announceInputRoom,
  announceProbeRoom,
  handleCodecClose,
  handleCodecConfigure,
  handleCodecOpen,
  handleFlush,
  handleProbe,
  handleReadFrame,
  handleReleaseFrame,
  handleReset,
  handleSubmitChunk,
  pumpSlotEncodedOutputs,
  type CodecOpsContext,
} from "./service-codec-ops.js"
import {
  abortAllUploads,
  handleAbortFrameUpload,
  handleBeginFrameUpload,
  handleSubmitFrame,
  handleUploadFrameStrip,
  type StagedFrameUpload,
  type UploadDispatchContext,
} from "./service-uploads.js"
import {
  decodeMediaCommand,
  encodeMediaReply,
  type DecodedMediaCommand,
  type EncodeMediaReplyInput,
} from "./wire.js"

const WAIT_POLL_MS = 20

export type MediaServiceRequest =
  | {
      readonly type: typeof MediaServiceMessageType.BOOTSTRAP
      readonly readers: SharedArrayBuffer
      readonly incarnation: number
      readonly bounded: boolean
    }
  | {
      readonly type: typeof MediaServiceMessageType.OPEN
      readonly grant: number
      readonly shared: SharedMediaBacking
    }
  | {
      readonly type: typeof MediaServiceMessageType.CLOSE
      readonly grant: number
      readonly id: number
    }
  | {
      readonly type: typeof MediaServiceMessageType.CANCEL_OPEN
      readonly grant: number
      readonly id: number
    }
  | {
      readonly type: typeof MediaServiceMessageType.REVOKE
      readonly grant: number
    }
  | {
      readonly type: typeof MediaServiceMessageType.DISPOSE
    }

export type MediaServiceReply =
  | {
      readonly type: typeof MediaServiceMessageType.OPENED
      readonly grant: number
      readonly id: number
    }
  | {
      readonly type: typeof MediaServiceMessageType.CLOSED
      readonly grant: number
      readonly id: number
    }
  | {
      readonly type: typeof MediaServiceMessageType.RETIRED
      readonly grant: number
    }
  | {
      readonly type: typeof MediaServiceMessageType.RETIREMENT_FAILED
      readonly grant: number
    }
  | {
      readonly type: typeof MediaServiceMessageType.DISPOSED
      readonly failed?: boolean
    }

export interface MediaServiceOptions {
  readonly access: ServiceAccess
  readonly env?: MediaCodecEnvironment
  readonly bounded?: boolean
  readonly flushDrainTimeoutMs?: number
  readonly credit?: PartitionedMediaCredit
}

/** Wakes the service when the program has moved one of the rings. */
interface RingWatch {
  readonly cells: Int32Array
  waiting: boolean
}

interface MediaConnectionOwner {
  readonly key: string
  readonly grant: number
  readonly id: number
  readonly access: ConnectionAccess
  readonly control: Int32Array
  readonly commandWatch: RingWatch
  readonly replyWatch: RingWatch
  readonly commands: RecordRing
  readonly replies: RecordRing
  readonly reader: LogicalReader
  readonly uploadArena: MediaArena
  readonly downloadArena: MediaArena
  readonly uploads: Map<number, StagedFrameUpload>
  phase: "live" | "retiring" | "retired"
  inFlightNativeCopies: number
  /** Replies that found no room in the ring, oldest first. The program gets them before any other. */
  readonly unsent: Uint8Array[]
  unsentBytes: number
  readonly retiredWaiters: (() => void)[]
}

function watchOf(ring: SharedArrayBuffer): RingWatch {
  const cells = new Int32Array(ring, 0, RECORD_RING_HEADER_BYTES / Int32Array.BYTES_PER_ELEMENT)
  return { cells, waiting: false }
}

function connKey(grant: number, id: number): string {
  return `${grant}:${id}`
}

/**
 * Dedicated WebCodecs media service running inside the lazy `waffle-media` Worker.
 * Reuses `ConnectionAccess`, `RecordRing`, `LogicalReader`, and partitioned `ServiceCredit(32 MiB)`.
 */
export class MediaService {
  readonly #connections = new Map<string, MediaConnectionOwner>()
  readonly #credit: PartitionedMediaCredit
  readonly #slots: MediaSlotTable
  readonly #env: MediaCodecEnvironment
  readonly #flushDrainTimeoutMs: number
  #scheduled = false
  #disposing = false

  constructor(
    private readonly send: (reply: MediaServiceReply) => void,
    private readonly options: MediaServiceOptions,
  ) {
    this.#credit = options.credit ?? new PartitionedMediaCredit()
    this.#slots = new MediaSlotTable({ bounded: options.bounded ?? false })
    this.#env = options.env ?? defaultCodecEnvironment()
    this.#flushDrainTimeoutMs =
      options.flushDrainTimeoutMs ?? MEDIA_LIMITS.defaultFlushDrainTimeoutMs
  }

  creditSnapshot(): MediaCreditSnapshot {
    return this.#credit.snapshot()
  }

  get slotTable(): MediaSlotTable {
    return this.#slots
  }

  receive(message: MediaServiceRequest): void {
    this.options.access.run(() => {
      switch (message.type) {
        case MediaServiceMessageType.OPEN:
          this.#openConnection(message.grant, message.shared)
          break
        case MediaServiceMessageType.CLOSE:
          void this.#beginRetireConnection(
            connKey(message.grant, message.id),
            GPU_TERMINAL.closed,
            false,
          )
          break
        case MediaServiceMessageType.CANCEL_OPEN:
          this.#cancelOpen(message.grant, message.id)
          break
        case MediaServiceMessageType.REVOKE:
          this.#revokeGrant(message.grant)
          break
        case MediaServiceMessageType.DISPOSE:
          this.#disposeAll()
          break
        case MediaServiceMessageType.BOOTSTRAP:
          break
      }
      return undefined
    })
  }

  /** Synchronously pumps all live connections once (also used by deterministic unit tests). */
  pumpOnce(): void {
    this.options.access.run(() => {
      this.#turn()
      return undefined
    })
  }

  #scheduleTurn(): void {
    if (this.#scheduled) return
    this.#scheduled = true
    queueMicrotask(() => {
      this.#scheduled = false
      this.options.access.run(() => {
        this.#turn()
        return undefined
      })
    })
  }

  #openConnection(grant: number, shared: SharedMediaBacking): void {
    const key = connKey(grant, shared.id)
    if (this.#disposing || this.#connections.has(key)) {
      this.#failControl(shared.control, MEDIA_ERRNO.pipe, GPU_TERMINAL.service)
      return
    }
    if (this.#connections.size >= MEDIA_LIMITS.maxConnections) {
      this.#failControl(shared.control, MEDIA_ERRNO.nomem, GPU_TERMINAL.resource)
      return
    }
    const control = new Int32Array(
      shared.control,
      0,
      shared.control.byteLength / Int32Array.BYTES_PER_ELEMENT,
    )
    let commands: RecordRing
    let replies: RecordRing
    let uploadArena: MediaArena
    let downloadArena: MediaArena
    let reader: LogicalReader
    try {
      commands = new RecordRing(shared.commands, GPU_COMMAND_HEADER_BYTES)
      replies = new RecordRing(shared.replies, GPU_COMPLETION_HEADER_BYTES)
      uploadArena = new MediaArena(shared.uploadArena, MediaArenaRole.UPLOAD, false)
      downloadArena = new MediaArena(shared.downloadArena, MediaArenaRole.DOWNLOAD, false)
      reader = new LogicalReader(
        {
          capacity: commands.capacity,
          recordHeaderBytes: commands.recordHeaderBytes,
          terminal: () => commands.terminal(),
          terminate: (reason) => commands.terminate(reason),
          readInto: (destination) => commands.readInto(destination),
        },
        this.#credit.createReaderCredit(),
      )
    } catch (error) {
      const isResource = error instanceof GpuResourceError
      this.#failControl(
        shared.control,
        isResource ? MEDIA_ERRNO.nomem : MEDIA_ERRNO.invalid,
        isResource ? GPU_TERMINAL.resource : GPU_TERMINAL.protocol,
      )
      return
    }

    const access = new ConnectionAccess(this.options.access, () => this.#scheduleTurn())
    const owner: MediaConnectionOwner = {
      key,
      grant,
      id: shared.id,
      access,
      control,
      commandWatch: watchOf(shared.commands),
      replyWatch: watchOf(shared.replies),
      commands,
      replies,
      reader,
      uploadArena,
      downloadArena,
      uploads: new Map(),
      phase: "live",
      inFlightNativeCopies: 0,
      unsent: [],
      unsentBytes: 0,
      retiredWaiters: [],
    }
    this.#connections.set(key, owner)
    atomicsStore(control, OpenControl.status, OpenStatus.open)
    atomicsNotify(control, OpenControl.status)
    this.send({ type: MediaServiceMessageType.OPENED, grant, id: shared.id })
    this.#scheduleTurn()
  }

  #failControl(controlSab: SharedArrayBuffer, errno: number, reason: number): void {
    const control = new Int32Array(
      controlSab,
      0,
      controlSab.byteLength / Int32Array.BYTES_PER_ELEMENT,
    )
    atomicsStore(control, OpenControl.reason, reason)
    atomicsStore(control, OpenControl.status, errno)
    atomicsNotify(control, OpenControl.status)
  }

  #turn(): void {
    for (const conn of Array.from(this.#connections.values())) {
      if (conn.phase !== "live") continue
      this.#drainConnection(conn)
    }
  }

  #drainConnection(conn: MediaConnectionOwner): void {
    const ran = conn.access.run(() => {
      if (conn.phase !== "live") return undefined
      this.#sendUnsent(conn)
      this.#reclaimAndPumpOutputs(conn)
      for (let step = 0; step < 64; step++) {
        if (conn.phase !== "live") return undefined
        if (this.#waitsForReader(conn)) return undefined
        const read = conn.reader.read()
        if (read.kind === RingResultKind.empty || read.kind === RingResultKind.readerClosed) {
          this.#watchRing(conn, conn.commandWatch)
          return undefined
        }
        if (read.kind === RingResultKind.progress) continue
        if (read.kind === RingResultKind.terminal) {
          void this.#beginRetireConnection(conn.key, read.reason, false)
          return undefined
        }
        try {
          const decoded = decodeMediaCommand(read.record.bytes)
          this.#dispatchCommand(conn, decoded)
        } catch (error) {
          void this.#beginRetireConnection(conn.key, errorToTerminalReason(error), false)
          return undefined
        } finally {
          read.record.release()
        }
      }
      this.#scheduleTurn()
      return undefined
    })
    if (ran === ServiceRun.closed && conn.phase === "live") {
      void this.#beginRetireConnection(conn.key, GPU_TERMINAL.service, false)
    }
  }

  #watchRing(conn: MediaConnectionOwner, watch: RingWatch): void {
    if (watch.waiting || conn.phase !== "live") return
    const seen = atomicsLoad(watch.cells, RING_WAKE_CELL)
    const waited = atomicsWaitAsyncFor(watch.cells, RING_WAKE_CELL, seen, WAIT_POLL_MS)
    if (!waited.async) {
      this.#scheduleTurn()
      return
    }
    watch.waiting = true
    void waited.value.then(() => {
      watch.waiting = false
      if (conn.phase === "live") this.#scheduleTurn()
    })
  }

  #reclaimAndPumpOutputs(conn: MediaConnectionOwner): void {
    const opsCtx = this.#codecOpsContext(conn)
    announceProbeRoom(opsCtx)
    for (const slot of this.#slots.connectionSlots(conn.key)) {
      pumpSlotEncodedOutputs(opsCtx, slot)
      announceInputRoom(opsCtx, slot)
    }
  }

  #reapReleasedRanges(conn: MediaConnectionOwner, slot: MediaCodecSlot): void {
    const reclaimed = conn.downloadArena.serviceReclaimReleasedDownloads()
    for (const handle of reclaimed) {
      const key = rangeKeyOf(handle.slotId, handle.generation)
      for (const s of this.#slots.connectionSlots(conn.key)) {
        this.#slots.releaseRangeKey(s, key)
      }
    }
    for (const key of Array.from(slot.publishedEncodedRanges)) {
      const [slotStr, genStr] = key.split(":")
      if (!conn.downloadArena.serviceIsDownloadReleased(Number(slotStr), Number(genStr))) continue
      slot.publishedEncodedRanges.delete(key)
    }
    // Also check any tracked range on `slot` directly in case it was already reclaimed earlier.
    for (const record of Array.from(slot.pinnedOutputs)) {
      for (const key of Array.from(record.pinnedRanges)) {
        const [slotStr, genStr] = key.split(":")
        if (!conn.downloadArena.serviceIsDownloadReleased(Number(slotStr), Number(genStr))) continue
        record.pinnedRanges.delete(key)
      }
      this.#slots.prunePinnedRecord(slot, record)
    }
  }

  #emitReply(conn: MediaConnectionOwner, input: EncodeMediaReplyInput): boolean {
    if (conn.phase !== "live") return false
    let bytes: Uint8Array
    try {
      bytes = encodeMediaReply(input, conn.replies.capacity)
    } catch (error) {
      const reason =
        error instanceof GpuResourceError ? GPU_TERMINAL.resource : GPU_TERMINAL.protocol
      void this.#beginRetireConnection(conn.key, reason, false)
      return false
    }
    if (conn.unsent.length === 0 && this.#writeReply(conn, bytes)) return true
    if (conn.phase !== "live") return false
    conn.unsent.push(bytes)
    conn.unsentBytes += bytes.byteLength
    this.#watchRing(conn, conn.replyWatch)
    return true
  }

  /** False when the ring is full, and also when it has ended, which retires the connection. */
  #writeReply(conn: MediaConnectionOwner, bytes: Uint8Array): boolean {
    const acquired = conn.replies.tryAcquireWriter()
    if (acquired.kind !== RingResultKind.acquired) {
      const reason =
        acquired.kind === RingResultKind.terminal ? acquired.reason : GPU_TERMINAL.resource
      void this.#beginRetireConnection(conn.key, reason, false)
      return false
    }
    try {
      const written = acquired.writer.tryWrite(bytes)
      if (written.kind === RingResultKind.terminal) {
        void this.#beginRetireConnection(conn.key, written.reason, false)
      }
      return written.kind === RingResultKind.written
    } finally {
      acquired.writer.release()
    }
  }

  #sendUnsent(conn: MediaConnectionOwner): void {
    let sent = 0
    while (sent < conn.unsent.length && this.#writeReply(conn, conn.unsent[sent]!)) {
      conn.unsentBytes -= conn.unsent[sent]!.byteLength
      sent++
    }
    conn.unsent.splice(0, sent)
    if (conn.unsent.length > 0) this.#watchRing(conn, conn.replyWatch)
  }

  /**
   * A program that sends commands and never reads replies would fill the service's memory. Its next
   * commands stay in the ring until it reads. A command that is partly read is finished first,
   * because it holds memory that other connections share.
   */
  #waitsForReader(conn: MediaConnectionOwner): boolean {
    return conn.unsentBytes >= MEDIA_LIMITS.maxUnsentReplyBytes && !conn.reader.assembling
  }

  #codecOpsContext(conn: MediaConnectionOwner): CodecOpsContext {
    return {
      connectionKey: conn.key,
      access: conn.access,
      downloadArena: conn.downloadArena,
      credit: this.#credit,
      slots: this.#slots,
      env: this.#env,
      uploads: conn.uploads,
      flushDrainTimeoutMs: this.#flushDrainTimeoutMs,
      isLive: () => conn.phase === "live",
      emit: (reply) => this.#emitReply(conn, reply),
      scheduleTurn: () => this.#scheduleTurn(),
      beginNativeCopy: () => {
        conn.inFlightNativeCopies++
      },
      endNativeCopy: () => {
        conn.inFlightNativeCopies = Math.max(0, conn.inFlightNativeCopies - 1)
        if (conn.phase === "retiring" && conn.inFlightNativeCopies === 0) {
          this.#completeConnectionRetirement(conn)
        }
      },
      reapReleasedRanges: (slot) => this.#reapReleasedRanges(conn, slot),
    }
  }

  #uploadContext(conn: MediaConnectionOwner): UploadDispatchContext {
    return {
      connectionKey: conn.key,
      uploadArena: conn.uploadArena,
      credit: this.#credit,
      slots: this.#slots,
      env: this.#env,
      uploads: conn.uploads,
      emit: (reply) => this.#emitReply(conn, reply),
      reapReleasedRanges: (slot) => this.#reapReleasedRanges(conn, slot),
      failCodec: (slot, errno, message) => {
        slot.state = "faulted"
        this.#slots.closeAllUnpinnedOutputs(slot)
        this.#emitReply(conn, {
          opcode: MediaReplyOpcode.CODEC_ERROR,
          requestId: 0,
          status: errno,
          retryDisposition: RetryDisposition.PERMANENT,
          meta: { codecId: slot.id, message },
        })
      },
    }
  }

  #dispatchCommand(conn: MediaConnectionOwner, cmd: DecodedMediaCommand): void {
    const opsCtx = this.#codecOpsContext(conn)
    switch (cmd.opcode) {
      case MediaCommandOpcode.PROBE:
        handleProbe(opsCtx, cmd)
        return
      case MediaCommandOpcode.CODEC_OPEN:
        handleCodecOpen(opsCtx, cmd)
        return
      case MediaCommandOpcode.CODEC_CONFIGURE:
        handleCodecConfigure(opsCtx, cmd)
        return
      case MediaCommandOpcode.SUBMIT_CHUNK:
        handleSubmitChunk(opsCtx, cmd)
        return
      case MediaCommandOpcode.SUBMIT_FRAME:
        handleSubmitFrame(this.#uploadContext(conn), cmd)
        return
      case MediaCommandOpcode.BEGIN_FRAME_UPLOAD:
        handleBeginFrameUpload(this.#uploadContext(conn), cmd)
        return
      case MediaCommandOpcode.UPLOAD_FRAME_STRIP:
        handleUploadFrameStrip(this.#uploadContext(conn), cmd)
        return
      case MediaCommandOpcode.ABORT_FRAME_UPLOAD:
        handleAbortFrameUpload(this.#uploadContext(conn), cmd)
        return
      case MediaCommandOpcode.READ_FRAME:
        handleReadFrame(opsCtx, cmd)
        return
      case MediaCommandOpcode.RELEASE_FRAME:
        handleReleaseFrame(opsCtx, cmd)
        return
      case MediaCommandOpcode.FLUSH:
        handleFlush(opsCtx, cmd)
        return
      case MediaCommandOpcode.RESET:
        handleReset(opsCtx, cmd)
        return
      case MediaCommandOpcode.CODEC_CLOSE:
        handleCodecClose(opsCtx, cmd)
        return
    }
  }

  #cancelOpen(grant: number, id: number): void {
    const key = connKey(grant, id)
    const conn = this.#connections.get(key)
    if (!conn) {
      this.send({ type: MediaServiceMessageType.CLOSED, grant, id })
      return
    }
    if (
      conn.phase !== "live" ||
      conn.inFlightNativeCopies > 0 ||
      this.#slots.connectionCodecCount(conn.key) > 0 ||
      conn.uploads.size > 0
    ) {
      void this.#beginRetireConnection(key, GPU_TERMINAL.closed, false)
      return
    }
    conn.phase = "retired"
    conn.access.seal()
    conn.reader.dispose(GPU_TERMINAL.closed)
    this.options.access.run(() => {
      atomicsStore(conn.control, OpenControl.status, OpenStatus.pending)
      atomicsNotify(conn.control, OpenControl.status)
      return undefined
    })
    this.#connections.delete(key)
    this.send({ type: MediaServiceMessageType.CLOSED, grant: conn.grant, id: conn.id })
  }

  #beginRetireConnection(key: string, reason: number, silent: boolean): Promise<void> {
    const conn = this.#connections.get(key)
    if (!conn) return Promise.resolve()
    if (conn.phase === "retired") return Promise.resolve()
    if (conn.phase === "retiring") {
      return new Promise<void>((resolve) => conn.retiredWaiters.push(resolve))
    }
    conn.phase = "retiring"
    conn.access.seal()
    conn.unsent.length = 0
    conn.unsentBytes = 0
    abortAllUploads(conn.uploads)
    this.#slots.retireConnection(conn.key, (s, g) =>
      conn.downloadArena.serviceInvalidateReadyDownload(s, g),
    )

    // Mirror terminal state onto rings, arenas, and control while still inside service access.
    this.options.access.run(() => {
      const selected = conn.commands.terminate(reason).reason
      conn.uploadArena.mirrorTerminal(selected)
      conn.downloadArena.mirrorTerminal(selected)
      publishClosedReply(conn.replies, selected)
      conn.replies.terminate(selected)
      atomicsStore(conn.control, OpenControl.reason, selected)
      const prevStatus = atomicsLoad(conn.control, OpenControl.status)
      if (prevStatus >= 0) {
        atomicsStore(
          conn.control,
          OpenControl.status,
          selected === GPU_TERMINAL.resource ? MEDIA_ERRNO.nomem : MEDIA_ERRNO.pipe,
        )
      }
      atomicsNotify(conn.control, OpenControl.status)
      conn.reader.dispose(selected)
      return undefined
    })

    if (!silent) {
      this.send({ type: MediaServiceMessageType.CLOSED, grant: conn.grant, id: conn.id })
    }
    if (conn.inFlightNativeCopies === 0) {
      this.#completeConnectionRetirement(conn)
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => conn.retiredWaiters.push(resolve))
  }

  #completeConnectionRetirement(conn: MediaConnectionOwner): void {
    if (conn.phase === "retired") return
    conn.phase = "retired"
    this.#connections.delete(conn.key)
    const waiters = conn.retiredWaiters.splice(0)
    for (const resolve of waiters) resolve()
  }

  #revokeGrant(grant: number): void {
    const matching = Array.from(this.#connections.values()).filter((c) => c.grant === grant)
    const pending = matching.map((c) =>
      this.#beginRetireConnection(c.key, GPU_TERMINAL.revoked, true),
    )
    void Promise.all(pending).then(() => {
      this.send({ type: MediaServiceMessageType.RETIRED, grant })
    })
  }

  #disposeAll(): void {
    this.#disposing = true
    const all = Array.from(this.#connections.values())
    const pending = all.map((c) => this.#beginRetireConnection(c.key, GPU_TERMINAL.closed, true))
    void Promise.all(pending).then(() => {
      this.send({ type: MediaServiceMessageType.DISPOSED })
    })
  }
}

function errorToTerminalReason(error: unknown): number {
  if (error instanceof GpuResourceError) return GPU_TERMINAL.resource
  if (error instanceof GpuProtocolError) return GPU_TERMINAL.protocol
  return GPU_TERMINAL.service
}

function publishClosedReply(ring: RecordRing, reason: number): void {
  let writer: RingWriter | undefined
  try {
    const acquired = ring.tryAcquireWriter()
    if (acquired.kind !== RingResultKind.acquired) return
    writer = acquired.writer
    const bytes = encodeMediaReply(
      {
        opcode: MediaReplyOpcode.CLOSED,
        requestId: 0,
        status: reason === GPU_TERMINAL.resource ? MEDIA_ERRNO.nomem : MEDIA_ERRNO.pipe,
        retryDisposition: RetryDisposition.PERMANENT,
        meta: { reason },
      },
      ring.capacity,
    )
    writer.tryWrite(bytes)
  } catch {
    /* Out-of-band termination word still closes an exhausted or corrupt ring. */
  } finally {
    writer?.release()
  }
}
