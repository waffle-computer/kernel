import {
  AUDIO_FORMAT_TO_CODE,
  VIDEO_FORMAT_TO_CODE,
  codecConstructorFor,
  decodedAudioBytes,
  isSupportedAudioSampleFormat,
  probeCodecConfig,
  readOptionalRect,
  validateDecodedVideoFrameFormat,
  validateVisibleRect,
  type AudioDataLike,
  type EncodedChunkLike,
  type EncodedChunkMetadataLike,
  type MediaCodecEnvironment,
  type NativeCodecLike,
  type VideoFrameLike,
} from "./codecs.js"
import type { MediaArena } from "./arena.js"
import type { PartitionedMediaCredit } from "./credit.js"
import { ServiceRun, type ServiceAccess } from "../display/service-readers.js"
import {
  MEDIA_ERRNO,
  MEDIA_LIMITS,
  MediaChunkType,
  MediaCodecKind,
  MediaReadFlag,
  MediaReplyOpcode,
  RetryDisposition,
} from "./protocol.js"
import {
  MediaCodecState,
  rangeKeyOf,
  safeCloseResource,
  type MediaCodecSlot,
  type MediaSlotTable,
  type PinnedOutputRecord,
} from "./slots.js"
import { abortCodecUploads, type StagedFrameUpload } from "./service-uploads.js"
import type { DecodedMediaCommand, EncodeMediaReplyInput } from "./wire.js"

export interface CodecOpsContext {
  readonly connectionKey: string
  readonly access: ServiceAccess
  readonly downloadArena: MediaArena
  readonly credit: PartitionedMediaCredit
  readonly slots: MediaSlotTable
  readonly env: MediaCodecEnvironment
  readonly uploads: Map<number, StagedFrameUpload>
  readonly flushDrainTimeoutMs: number
  readonly isLive: () => boolean
  readonly emit: (reply: EncodeMediaReplyInput) => boolean
  readonly scheduleTurn: () => void
  readonly beginNativeCopy: () => void
  readonly endNativeCopy: () => void
  readonly reapReleasedRanges: (slot: MediaCodecSlot) => void
}

/** Codec IDs start at 1. */
const NO_CODEC_ID = 0

function isValidCodecKind(value: unknown): value is MediaCodecKind {
  return (
    value === MediaCodecKind.VIDEO_DECODER ||
    value === MediaCodecKind.VIDEO_ENCODER ||
    value === MediaCodecKind.AUDIO_DECODER ||
    value === MediaCodecKind.AUDIO_ENCODER
  )
}

function bufferSourceToBytes(source: BufferSource): Uint8Array {
  if (source instanceof ArrayBuffer) return new Uint8Array(source, 0, source.byteLength)
  return new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ""
  for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]!)
  return btoa(binary)
}

function base64ToBytes(encoded: string): Uint8Array {
  const binary = atob(encoded)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

function hydrateConfigDescription(raw: Record<string, unknown>): Record<string, unknown> {
  if (typeof raw.descriptionBase64 !== "string") return raw
  const copy: Record<string, unknown> = { ...raw }
  copy.description = base64ToBytes(raw.descriptionBase64)
  delete copy.descriptionBase64
  return copy
}

/** Handles `PROBE` with pending-probe quota bounds. */
export function handleProbe(ctx: CodecOpsContext, cmd: DecodedMediaCommand): void {
  const kind = cmd.meta.kind
  const rawConfig = cmd.meta.config
  if (!isValidCodecKind(kind) || typeof rawConfig !== "object" || rawConfig === null) {
    ctx.emit({
      opcode: MediaReplyOpcode.PROBE_RESULT,
      requestId: cmd.requestId,
      status: MEDIA_ERRNO.invalid,
      retryDisposition: RetryDisposition.PERMANENT,
    })
    return
  }
  if (!ctx.slots.tryBeginProbe(ctx.connectionKey)) {
    ctx.emit({
      opcode: MediaReplyOpcode.PROBE_RESULT,
      requestId: cmd.requestId,
      status: MEDIA_ERRNO.again,
      retryDisposition: RetryDisposition.RETRY_AFTER_DRAIN,
    })
    return
  }
  const hydrated = hydrateConfigDescription(rawConfig as Record<string, unknown>)
  void probeCodecConfig(kind, hydrated, ctx.env).then((probed) => {
    ctx.slots.endProbe(ctx.connectionKey)
    if (!ctx.isLive()) return
    ctx.access.run(() => {
      if (!ctx.isLive()) return undefined
      ctx.emit({
        opcode: MediaReplyOpcode.PROBE_RESULT,
        requestId: cmd.requestId,
        status: probed.supported ? 0 : MEDIA_ERRNO.notsup,
        retryDisposition: probed.supported ? RetryDisposition.NONE : RetryDisposition.PERMANENT,
        meta: { supported: probed.supported, codec: probed.config.codec },
      })
      return undefined
    })
  })
}

/** Handles `CODEC_OPEN` (optionally with an initial `config` requiring post-probe quota recheck). */
export function handleCodecOpen(ctx: CodecOpsContext, cmd: DecodedMediaCommand): void {
  const kind = cmd.meta.kind
  const requestedMaxInFlight =
    typeof cmd.meta.maxInFlight === "number" ? cmd.meta.maxInFlight : undefined
  const rawConfig = cmd.meta.config
  if (!isValidCodecKind(kind)) {
    ctx.emit({
      opcode: MediaReplyOpcode.OPEN_CODEC,
      requestId: cmd.requestId,
      status: MEDIA_ERRNO.invalid,
      retryDisposition: RetryDisposition.PERMANENT,
    })
    return
  }
  if (!ctx.slots.canAllocateCodec(ctx.connectionKey)) {
    ctx.emit({
      opcode: MediaReplyOpcode.OPEN_CODEC,
      requestId: cmd.requestId,
      status: MEDIA_ERRNO.mfile,
      retryDisposition: RetryDisposition.RETRY_AFTER_DRAIN,
    })
    return
  }
  if (rawConfig === undefined) {
    const slot = ctx.slots.allocateSlot(ctx.connectionKey, kind, requestedMaxInFlight)
    ctx.emit({
      opcode: MediaReplyOpcode.OPEN_CODEC,
      requestId: cmd.requestId,
      status: slot ? 0 : MEDIA_ERRNO.mfile,
      retryDisposition: slot ? RetryDisposition.NONE : RetryDisposition.RETRY_AFTER_DRAIN,
      meta: slot ? { codecId: slot.id } : {},
    })
    return
  }
  if (typeof rawConfig !== "object" || rawConfig === null) {
    ctx.emit({
      opcode: MediaReplyOpcode.OPEN_CODEC,
      requestId: cmd.requestId,
      status: MEDIA_ERRNO.invalid,
      retryDisposition: RetryDisposition.PERMANENT,
    })
    return
  }
  if (!ctx.slots.tryBeginProbe(ctx.connectionKey)) {
    ctx.emit({
      opcode: MediaReplyOpcode.OPEN_CODEC,
      requestId: cmd.requestId,
      status: MEDIA_ERRNO.again,
      retryDisposition: RetryDisposition.RETRY_AFTER_DRAIN,
    })
    return
  }
  const hydrated = hydrateConfigDescription(rawConfig as Record<string, unknown>)
  void probeCodecConfig(kind, hydrated, ctx.env).then((probed) => {
    ctx.slots.endProbe(ctx.connectionKey)
    if (!ctx.isLive()) return
    ctx.access.run(() => {
      if (!ctx.isLive()) return undefined
      if (!probed.supported) {
        ctx.emit({
          opcode: MediaReplyOpcode.OPEN_CODEC,
          requestId: cmd.requestId,
          status: MEDIA_ERRNO.notsup,
          retryDisposition: RetryDisposition.PERMANENT,
        })
        return undefined
      }
      // Post-probe quota recheck before committing the slot.
      const slot = ctx.slots.allocateSlot(ctx.connectionKey, kind, requestedMaxInFlight)
      if (!slot) {
        ctx.emit({
          opcode: MediaReplyOpcode.OPEN_CODEC,
          requestId: cmd.requestId,
          status: MEDIA_ERRNO.mfile,
          retryDisposition: RetryDisposition.RETRY_AFTER_DRAIN,
        })
        return undefined
      }
      const configured = instantiateAndConfigureCodec(ctx, slot, probed.config)
      if (!configured) {
        ctx.slots.closeSlot(slot, (s, g) => ctx.downloadArena.serviceInvalidateReadyDownload(s, g))
        ctx.emit({
          opcode: MediaReplyOpcode.OPEN_CODEC,
          requestId: cmd.requestId,
          status: MEDIA_ERRNO.notsup,
          retryDisposition: RetryDisposition.PERMANENT,
        })
        return undefined
      }
      ctx.emit({
        opcode: MediaReplyOpcode.OPEN_CODEC,
        requestId: cmd.requestId,
        status: 0,
        retryDisposition: RetryDisposition.NONE,
        meta: { codecId: slot.id, codec: probed.config.codec },
      })
      return undefined
    })
  })
}

/**
 * Handles `CODEC_CONFIGURE`:
 * - Captures `expectedEpoch = slot.codecEpoch` before `await isConfigSupported()`
 * - Rechecks liveness and `slot.codecEpoch === expectedEpoch` after probe settles
 * - Constructs a FRESH WebCodecs codec instance whose callbacks capture `expectedEpoch`
 */
export function handleCodecConfigure(ctx: CodecOpsContext, cmd: DecodedMediaCommand): void {
  const codecId = typeof cmd.meta.codecId === "number" ? cmd.meta.codecId : 0
  const rawConfig = cmd.meta.config
  const slot = ctx.slots.getSlot(ctx.connectionKey, codecId)
  if (!slot || slot.state === MediaCodecState.CLOSED) {
    ctx.emit({
      opcode: MediaReplyOpcode.CONFIGURE_DONE,
      requestId: cmd.requestId,
      status: MEDIA_ERRNO.badf,
      retryDisposition: RetryDisposition.PERMANENT,
      meta: { codecId },
    })
    return
  }
  if (slot.state === MediaCodecState.FAULTED) {
    ctx.emit({
      opcode: MediaReplyOpcode.CONFIGURE_DONE,
      requestId: cmd.requestId,
      status: MEDIA_ERRNO.io,
      retryDisposition: RetryDisposition.PERMANENT,
      meta: { codecId },
    })
    return
  }
  if (slot.state === MediaCodecState.FLUSHING || slot.pendingConfigure) {
    ctx.emit({
      opcode: MediaReplyOpcode.CONFIGURE_DONE,
      requestId: cmd.requestId,
      status: MEDIA_ERRNO.busy,
      retryDisposition: RetryDisposition.RETRY_AFTER_DRAIN,
      meta: { codecId },
    })
    return
  }
  if (slot.state !== MediaCodecState.UNCONFIGURED) {
    ctx.emit({
      opcode: MediaReplyOpcode.CONFIGURE_DONE,
      requestId: cmd.requestId,
      status: MEDIA_ERRNO.invalid,
      retryDisposition: RetryDisposition.RECONFIGURE_REQUIRED,
      meta: { codecId },
    })
    return
  }
  if (typeof rawConfig !== "object" || rawConfig === null) {
    ctx.emit({
      opcode: MediaReplyOpcode.CONFIGURE_DONE,
      requestId: cmd.requestId,
      status: MEDIA_ERRNO.invalid,
      retryDisposition: RetryDisposition.PERMANENT,
      meta: { codecId },
    })
    return
  }
  if (!ctx.slots.tryBeginProbe(ctx.connectionKey)) {
    ctx.emit({
      opcode: MediaReplyOpcode.CONFIGURE_DONE,
      requestId: cmd.requestId,
      status: MEDIA_ERRNO.again,
      retryDisposition: RetryDisposition.RETRY_AFTER_DRAIN,
      meta: { codecId },
    })
    return
  }
  const expectedEpoch = slot.codecEpoch
  const pending = { requestId: cmd.requestId, epoch: expectedEpoch, cancelled: false }
  slot.pendingConfigure = pending
  const hydrated = hydrateConfigDescription(rawConfig as Record<string, unknown>)

  void probeCodecConfig(slot.kind, hydrated, ctx.env).then((probed) => {
    ctx.slots.endProbe(ctx.connectionKey)
    if (!ctx.isLive()) return
    ctx.access.run(() => {
      if (!ctx.isLive()) return undefined
      if (pending.cancelled || slot.codecEpoch !== expectedEpoch) return undefined
      slot.pendingConfigure = undefined
      if (slot.state !== MediaCodecState.UNCONFIGURED) {
        ctx.emit({
          opcode: MediaReplyOpcode.CONFIGURE_DONE,
          requestId: cmd.requestId,
          status: slot.state === MediaCodecState.FAULTED ? MEDIA_ERRNO.io : MEDIA_ERRNO.busy,
          retryDisposition:
            slot.state === MediaCodecState.FAULTED
              ? RetryDisposition.PERMANENT
              : RetryDisposition.RETRY_AFTER_DRAIN,
          meta: { codecId },
        })
        return undefined
      }
      if (!probed.supported) {
        ctx.emit({
          opcode: MediaReplyOpcode.CONFIGURE_DONE,
          requestId: cmd.requestId,
          status: MEDIA_ERRNO.notsup,
          retryDisposition: RetryDisposition.PERMANENT,
          meta: { codecId },
        })
        return undefined
      }
      const ok = instantiateAndConfigureCodec(ctx, slot, probed.config)
      ctx.emit({
        opcode: MediaReplyOpcode.CONFIGURE_DONE,
        requestId: cmd.requestId,
        status: ok ? 0 : MEDIA_ERRNO.notsup,
        retryDisposition: ok ? RetryDisposition.NONE : RetryDisposition.PERMANENT,
        meta: { codecId, codec: probed.config.codec },
      })
      return undefined
    })
  })
}

function instantiateAndConfigureCodec(
  ctx: CodecOpsContext,
  slot: MediaCodecSlot,
  normalizedConfig: Record<string, unknown>,
): boolean {
  const ctor = codecConstructorFor(slot.kind, ctx.env)
  if (!ctor) return false
  ctx.slots.closeNativeInstance(slot)
  const capturedEpoch = slot.codecEpoch
  const capturedInstanceEpoch = ++slot.instanceEpoch
  let instance: NativeCodecLike | undefined
  try {
    instance = new ctor({
      output: (output, metadata) =>
        onCodecOutput(ctx, slot, capturedEpoch, capturedInstanceEpoch, output, metadata),
      error: (error) => onCodecError(ctx, slot, capturedEpoch, capturedInstanceEpoch, error),
    })
    instance.ondequeue = () => {
      if (
        slot.codecEpoch !== capturedEpoch ||
        slot.instanceEpoch !== capturedInstanceEpoch ||
        slot.state === MediaCodecState.FAULTED ||
        slot.state === MediaCodecState.CLOSED ||
        !ctx.isLive()
      )
        return
      ctx.scheduleTurn()
    }
    instance.configure(normalizedConfig)
  } catch {
    if (instance) safeCloseResource(instance)
    ctx.slots.closeNativeInstance(slot)
    return false
  }
  slot.instance = instance
  slot.state = MediaCodecState.CONFIGURED
  slot.needsKeyFrame = slot.kind === MediaCodecKind.VIDEO_DECODER
  return true
}

function isStaleOrTerminalCallback(
  ctx: CodecOpsContext,
  slot: MediaCodecSlot,
  capturedEpoch: number,
  capturedInstanceEpoch: number,
): boolean {
  return (
    !ctx.isLive() ||
    slot.codecEpoch !== capturedEpoch ||
    slot.instanceEpoch !== capturedInstanceEpoch ||
    slot.state === MediaCodecState.CLOSED ||
    slot.state === MediaCodecState.FAULTED
  )
}

function onCodecOutput(
  ctx: CodecOpsContext,
  slot: MediaCodecSlot,
  capturedEpoch: number,
  capturedInstanceEpoch: number,
  output: unknown,
  metadata?: EncodedChunkMetadataLike,
): void {
  const isDecoder =
    slot.kind === MediaCodecKind.VIDEO_DECODER || slot.kind === MediaCodecKind.AUDIO_DECODER
  const closeIfDecoder = () => {
    if (isDecoder && output && typeof (output as { close?: unknown }).close === "function") {
      safeCloseResource(output as { close(): void })
    }
  }
  if (isStaleOrTerminalCallback(ctx, slot, capturedEpoch, capturedInstanceEpoch)) {
    closeIfDecoder()
    return
  }
  const ran = ctx.access.run(() => {
    if (isStaleOrTerminalCallback(ctx, slot, capturedEpoch, capturedInstanceEpoch)) {
      closeIfDecoder()
      return undefined
    }
    if (slot.kind === MediaCodecKind.VIDEO_DECODER) {
      handleDecodedVideoFrame(ctx, slot, output as VideoFrameLike)
      return undefined
    }
    if (slot.kind === MediaCodecKind.AUDIO_DECODER) {
      handleDecodedAudioData(ctx, slot, output as AudioDataLike)
      return undefined
    }
    handleEncodedChunkOutput(ctx, slot, output as EncodedChunkLike, metadata)
    return undefined
  })
  if (ran === ServiceRun.closed) closeIfDecoder()
}

/** Past the limit for open outputs this ends the decoder and closes its frames. Other codecs go on. */
function holdDecodedOutput(
  ctx: CodecOpsContext,
  slot: MediaCodecSlot,
  kind: "video" | "audio",
  resource: VideoFrameLike | AudioDataLike,
  cost: number,
): PinnedOutputRecord | undefined {
  if (ctx.slots.hasNativeOutputRoom(slot, cost))
    return ctx.slots.pinDecodedOutput(slot, kind, resource, cost)
  safeCloseResource(resource)
  faultCodecSlot(ctx, slot, MEDIA_ERRNO.nospc, "Too many decoded outputs are held")
  return undefined
}

function handleDecodedVideoFrame(
  ctx: CodecOpsContext,
  slot: MediaCodecSlot,
  frame: VideoFrameLike,
): void {
  const format = validateDecodedVideoFrameFormat(frame)
  if (!format) {
    safeCloseResource(frame)
    faultCodecSlot(ctx, slot, MEDIA_ERRNO.notsup, "Unsupported or null VideoFrame pixel format")
    return
  }
  const record = holdDecodedOutput(ctx, slot, "video", frame, 1)
  if (!record) return
  let allocSize = 0
  try {
    allocSize = frame.allocationSize()
  } catch {
    allocSize = 0
  }
  ctx.emit({
    opcode: MediaReplyOpcode.OUTPUT_VIDEO_FRAME,
    requestId: 0,
    status: 0,
    retryDisposition: RetryDisposition.NONE,
    meta: {
      codecId: slot.id,
      outputId: record.outputId,
      format,
      formatCode: VIDEO_FORMAT_TO_CODE[format],
      codedWidth: frame.codedWidth,
      codedHeight: frame.codedHeight,
      visibleRect: frame.visibleRect ?? null,
      timestamp: frame.timestamp,
      duration: frame.duration ?? null,
      allocationSize: allocSize,
    },
  })
}

function handleDecodedAudioData(
  ctx: CodecOpsContext,
  slot: MediaCodecSlot,
  data: AudioDataLike,
): void {
  const format = data.format
  if (format === null || !isSupportedAudioSampleFormat(format)) {
    safeCloseResource(data)
    faultCodecSlot(ctx, slot, MEDIA_ERRNO.notsup, "Unsupported AudioData sample format")
    return
  }
  const cost = Math.max(decodedAudioBytes(format, data), MEDIA_LIMITS.minNativeAudioOutputBytes)
  const record = holdDecodedOutput(ctx, slot, "audio", data, cost)
  if (!record) return
  ctx.emit({
    opcode: MediaReplyOpcode.OUTPUT_AUDIO_DATA,
    requestId: 0,
    status: 0,
    retryDisposition: RetryDisposition.NONE,
    meta: {
      codecId: slot.id,
      outputId: record.outputId,
      format,
      formatCode: AUDIO_FORMAT_TO_CODE[format],
      sampleRate: data.sampleRate,
      numberOfFrames: data.numberOfFrames,
      numberOfChannels: data.numberOfChannels,
      timestamp: data.timestamp,
      duration: data.duration,
    },
  })
}

function handleEncodedChunkOutput(
  ctx: CodecOpsContext,
  slot: MediaCodecSlot,
  chunk: EncodedChunkLike,
  metadata?: EncodedChunkMetadataLike,
): void {
  const byteLength = chunk.byteLength
  if (byteLength > ctx.downloadArena.dataBytes) {
    faultCodecSlot(ctx, slot, MEDIA_ERRNO.nospc, "Encoded chunk exceeds downloadArena capacity")
    return
  }
  const description = metadata?.decoderConfig?.description
  const decoderConfigDescription = description
    ? bytesToBase64(bufferSourceToBytes(description))
    : undefined

  // Try direct publication into downloadArena first when queue is empty.
  if (slot.queuedEncoded.length === 0) {
    const direct = ctx.downloadArena.serviceBeginDownloadWrite(byteLength, slot.id)
    if (direct) {
      try {
        chunk.copyTo(direct.view)
        ctx.downloadArena.serviceFinishDownloadWrite(direct.handle.slotId, direct.handle.generation)
        slot.publishedEncodedRanges.add(rangeKeyOf(direct.handle.slotId, direct.handle.generation))
        ctx.emit({
          opcode: MediaReplyOpcode.OUTPUT_CHUNK,
          requestId: 0,
          status: 0,
          retryDisposition: RetryDisposition.NONE,
          meta: {
            codecId: slot.id,
            chunkType: chunk.type,
            timestamp: chunk.timestamp,
            duration: chunk.duration ?? null,
            byteLength,
            slotId: direct.handle.slotId,
            generation: direct.handle.generation,
            offset: direct.handle.offset,
            ...(decoderConfigDescription ? { decoderConfigDescription } : {}),
          },
        })
        return
      } catch {
        ctx.downloadArena.serviceAbortDownloadWrite(direct.handle.slotId, direct.handle.generation)
        faultCodecSlot(ctx, slot, MEDIA_ERRNO.io, "Encoded chunk copy failed")
        return
      }
    }
  }

  // downloadArena is temporarily full: queue inside 30 MiB staging ceiling.
  const releaseCredit = ctx.credit.tryReserveStaging(byteLength)
  if (!releaseCredit) {
    faultCodecSlot(ctx, slot, MEDIA_ERRNO.nospc, "Staging credit exhausted while draining outputs")
    return
  }
  const staged = new Uint8Array(byteLength)
  try {
    chunk.copyTo(staged)
  } catch {
    releaseCredit()
    faultCodecSlot(ctx, slot, MEDIA_ERRNO.io, "Encoded chunk staging copy failed")
    return
  }
  slot.queuedEncoded.push({
    bytes: staged,
    chunkType: chunk.type,
    timestamp: chunk.timestamp,
    duration: chunk.duration ?? null,
    decoderConfigDescription,
    releaseCredit,
  })
}

function onCodecError(
  ctx: CodecOpsContext,
  slot: MediaCodecSlot,
  capturedEpoch: number,
  capturedInstanceEpoch: number,
  error: unknown,
): void {
  if (isStaleOrTerminalCallback(ctx, slot, capturedEpoch, capturedInstanceEpoch)) return
  ctx.access.run(() => {
    if (isStaleOrTerminalCallback(ctx, slot, capturedEpoch, capturedInstanceEpoch)) return undefined
    const message = error instanceof Error ? error.message.slice(0, 256) : "Codec error"
    faultCodecSlot(ctx, slot, MEDIA_ERRNO.io, message)
    return undefined
  })
}

/** Transitions a codec slot to `faulted`, closes its native instance, cleans up outputs/uploads, and emits `CODEC_ERROR`. */
function faultCodecSlot(
  ctx: CodecOpsContext,
  slot: MediaCodecSlot,
  errno: number,
  message: string,
): void {
  if (slot.state === MediaCodecState.CLOSED || slot.state === MediaCodecState.FAULTED) return
  slot.state = MediaCodecState.FAULTED
  slot.instanceEpoch++
  ctx.slots.closeNativeInstance(slot)
  abortCodecUploads(ctx.uploads, slot.id)
  ctx.slots.closeAllUnpinnedOutputs(slot)
  ctx.slots.dropQueuedEncoded(slot)
  if (slot.pendingFlush && slot.pendingFlush.failedErrno === undefined) {
    slot.pendingFlush.failedErrno = errno
  }
  ctx.emit({
    opcode: MediaReplyOpcode.CODEC_ERROR,
    requestId: 0,
    status: errno,
    retryDisposition: RetryDisposition.PERMANENT,
    meta: { codecId: slot.id, message },
  })
}

function parseChunkType(value: unknown): MediaChunkType | undefined {
  if (value === MediaChunkType.KEY || value === MediaChunkType.DELTA) return value
  return undefined
}

/** Handles `SUBMIT_CHUNK` using the shared `admitCodecInput(slot)` gate and keyframe enforcement. */
export function handleSubmitChunk(ctx: CodecOpsContext, cmd: DecodedMediaCommand): void {
  const codecId = typeof cmd.meta.codecId === "number" ? cmd.meta.codecId : 0
  const chunkType = parseChunkType(cmd.meta.chunkType)
  const timestamp = typeof cmd.meta.timestamp === "number" ? cmd.meta.timestamp : 0
  const duration = typeof cmd.meta.duration === "number" ? cmd.meta.duration : undefined
  const reply = (status: number, retryDisposition: RetryDisposition = RetryDisposition.NONE) => {
    ctx.emit({
      opcode: MediaReplyOpcode.SUBMIT_ACK,
      requestId: cmd.requestId,
      status,
      retryDisposition,
      meta: { codecId },
    })
  }
  if (!chunkType) {
    reply(MEDIA_ERRNO.invalid, RetryDisposition.PERMANENT)
    return
  }
  const slot = ctx.slots.getSlot(ctx.connectionKey, codecId)
  if (!slot) {
    reply(MEDIA_ERRNO.badf, RetryDisposition.PERMANENT)
    return
  }
  const admission = ctx.slots.admitCodecInput(
    slot,
    ctx.reapReleasedRanges,
    chunkType,
    ctx.credit.availableStagingBytes,
  )
  if (!admission.ok) {
    reply(admission.errno, admission.retryDisposition)
    return
  }
  const ctor =
    slot.kind === MediaCodecKind.VIDEO_DECODER
      ? ctx.env.EncodedVideoChunk
      : ctx.env.EncodedAudioChunk
  if (!ctor || !slot.instance?.decode) {
    reply(MEDIA_ERRNO.notsup, RetryDisposition.PERMANENT)
    return
  }
  try {
    const init: Record<string, unknown> = {
      type: chunkType,
      timestamp,
      data: cmd.binary,
    }
    if (duration !== undefined) init.duration = duration
    const chunk = new ctor(init)
    slot.instance.decode(chunk)
    if (slot.kind === MediaCodecKind.VIDEO_DECODER && chunkType === MediaChunkType.KEY) {
      slot.needsKeyFrame = false
    }
    reply(0, RetryDisposition.NONE)
  } catch {
    reply(MEDIA_ERRNO.io, RetryDisposition.PERMANENT)
  }
}

/** Handles `READ_FRAME` with pinned async `VideoFrame.copyTo(sabView)` or sync `AudioData.copyTo(sabView)`. */
export function handleReadFrame(ctx: CodecOpsContext, cmd: DecodedMediaCommand): void {
  const codecId = typeof cmd.meta.codecId === "number" ? cmd.meta.codecId : 0
  const outputId = typeof cmd.meta.outputId === "number" ? cmd.meta.outputId : 0
  const flags = typeof cmd.meta.flags === "number" ? cmd.meta.flags : MediaReadFlag.NONE
  const autoRelease = (flags & MediaReadFlag.AUTO_RELEASE) !== 0
  const replyError = (
    status: number,
    retryDisposition: RetryDisposition = RetryDisposition.NONE,
  ) => {
    ctx.emit({
      opcode: MediaReplyOpcode.READ_DONE,
      requestId: cmd.requestId,
      status,
      retryDisposition,
      meta: { codecId, outputId },
    })
  }
  const slot = ctx.slots.getSlot(ctx.connectionKey, codecId)
  if (!slot) {
    replyError(MEDIA_ERRNO.badf, RetryDisposition.PERMANENT)
    return
  }
  const record = slot.liveOutputs.get(outputId)
  if (!record || record.closed) {
    replyError(MEDIA_ERRNO.badf, RetryDisposition.PERMANENT)
    return
  }
  if (record.kind === "audio") {
    readAudioOutput(ctx, cmd, slot, record, autoRelease)
    return
  }
  readVideoOutput(ctx, cmd, slot, record, autoRelease)
}

function emitReadError(
  ctx: CodecOpsContext,
  requestId: number,
  codecId: number,
  outputId: number,
  status: number,
  retryDisposition: RetryDisposition,
  extra?: Record<string, unknown>,
): void {
  ctx.emit({
    opcode: MediaReplyOpcode.READ_DONE,
    requestId,
    status,
    retryDisposition,
    meta: extra ? { codecId, outputId, ...extra } : { codecId, outputId },
  })
}

function beginOutputDownloadAlloc(
  ctx: CodecOpsContext,
  requestId: number,
  slot: MediaCodecSlot,
  outputId: number,
  size: number,
) {
  const existingPending = slot.pendingReads.get(requestId)
  if (existingPending && !existingPending.cancelled) {
    emitReadError(
      ctx,
      requestId,
      slot.id,
      outputId,
      MEDIA_ERRNO.busy,
      RetryDisposition.RETRY_AFTER_DRAIN,
    )
    return undefined
  }
  const alloc = ctx.downloadArena.serviceBeginDownloadWrite(size, slot.id)
  if (!alloc) {
    ctx.slots.refuseRead(slot, size)
    emitReadError(
      ctx,
      requestId,
      slot.id,
      outputId,
      MEDIA_ERRNO.again,
      RetryDisposition.RETRY_AFTER_DRAIN,
    )
    return undefined
  }
  return alloc
}

function readAudioOutput(
  ctx: CodecOpsContext,
  cmd: DecodedMediaCommand,
  slot: MediaCodecSlot,
  record: PinnedOutputRecord,
  autoRelease: boolean,
): void {
  const audio = record.resource as AudioDataLike
  const planeIndex = typeof cmd.meta.planeIndex === "number" ? cmd.meta.planeIndex : 0
  const targetFormat = typeof cmd.meta.format === "string" ? cmd.meta.format : undefined
  const copyOpts = targetFormat ? { planeIndex, format: targetFormat } : { planeIndex }
  let size: number
  try {
    size = audio.allocationSize(copyOpts)
  } catch {
    emitReadError(
      ctx,
      cmd.requestId,
      slot.id,
      record.outputId,
      MEDIA_ERRNO.invalid,
      RetryDisposition.PERMANENT,
    )
    return
  }
  if (size > ctx.downloadArena.dataBytes) {
    emitReadError(
      ctx,
      cmd.requestId,
      slot.id,
      record.outputId,
      MEDIA_ERRNO.fbig,
      RetryDisposition.PERMANENT,
    )
    return
  }
  const alloc = beginOutputDownloadAlloc(ctx, cmd.requestId, slot, record.outputId, size)
  if (!alloc) return
  try {
    audio.copyTo(alloc.view, copyOpts)
  } catch {
    ctx.downloadArena.serviceAbortDownloadWrite(alloc.handle.slotId, alloc.handle.generation)
    emitReadError(
      ctx,
      cmd.requestId,
      slot.id,
      record.outputId,
      MEDIA_ERRNO.io,
      RetryDisposition.PERMANENT,
    )
    return
  }
  ctx.downloadArena.serviceFinishDownloadWrite(alloc.handle.slotId, alloc.handle.generation)
  record.pinnedRanges.add(rangeKeyOf(alloc.handle.slotId, alloc.handle.generation))
  if (autoRelease) ctx.slots.releaseLiveOutput(slot, record.outputId)
  ctx.emit({
    opcode: MediaReplyOpcode.READ_DONE,
    requestId: cmd.requestId,
    status: 0,
    retryDisposition: RetryDisposition.NONE,
    meta: {
      codecId: slot.id,
      outputId: record.outputId,
      slotId: alloc.handle.slotId,
      generation: alloc.handle.generation,
      offset: alloc.handle.offset,
      length: alloc.handle.length,
    },
  })
}

function readVideoOutput(
  ctx: CodecOpsContext,
  cmd: DecodedMediaCommand,
  slot: MediaCodecSlot,
  record: PinnedOutputRecord,
  autoRelease: boolean,
): void {
  const frame = record.resource as VideoFrameLike
  const rect = readOptionalRect(cmd.meta.rect)
  if (rect && !validateVisibleRect(rect, frame.codedWidth, frame.codedHeight)) {
    emitReadError(
      ctx,
      cmd.requestId,
      slot.id,
      record.outputId,
      MEDIA_ERRNO.invalid,
      RetryDisposition.PERMANENT,
    )
    return
  }
  const copyOpts = rect ? { rect } : undefined
  let size: number
  try {
    size = frame.allocationSize(copyOpts)
  } catch {
    emitReadError(
      ctx,
      cmd.requestId,
      slot.id,
      record.outputId,
      MEDIA_ERRNO.invalid,
      RetryDisposition.PERMANENT,
    )
    return
  }
  if (size > ctx.downloadArena.dataBytes) {
    emitReadError(
      ctx,
      cmd.requestId,
      slot.id,
      record.outputId,
      MEDIA_ERRNO.fbig,
      RetryDisposition.PERMANENT,
      { requiredBytes: size },
    )
    return
  }
  const alloc = beginOutputDownloadAlloc(ctx, cmd.requestId, slot, record.outputId, size)
  if (!alloc) return

  const key = rangeKeyOf(alloc.handle.slotId, alloc.handle.generation)
  record.activeCopies++
  record.pinnedRanges.add(key)
  ctx.beginNativeCopy()
  const pending = {
    requestId: cmd.requestId,
    outputId: record.outputId,
    slotId: alloc.handle.slotId,
    generation: alloc.handle.generation,
    rangeKey: key,
    cancelled: false,
  }
  slot.pendingReads.set(cmd.requestId, pending)

  let copyPromise: Promise<readonly { readonly offset: number; readonly stride: number }[]>
  try {
    copyPromise = frame.copyTo(alloc.view, copyOpts)
  } catch (error) {
    copyPromise = Promise.reject(error)
  }

  void copyPromise.then(
    (layout) =>
      settleVideoCopy(ctx, slot, record, pending, alloc.handle, autoRelease, layout, true),
    () => settleVideoCopy(ctx, slot, record, pending, alloc.handle, autoRelease, undefined, false),
  )
}

function settleVideoCopy(
  ctx: CodecOpsContext,
  slot: MediaCodecSlot,
  record: PinnedOutputRecord,
  pending: {
    readonly requestId: number
    readonly slotId: number
    readonly generation: number
    readonly rangeKey: string
    cancelled: boolean
  },
  handle: {
    readonly slotId: number
    readonly generation: number
    readonly offset: number
    readonly length: number
  },
  autoRelease: boolean,
  layout: readonly { readonly offset: number; readonly stride: number }[] | undefined,
  ok: boolean,
): void {
  if (slot.pendingReads.get(pending.requestId) === pending) {
    slot.pendingReads.delete(pending.requestId)
  }
  const shouldClose = pending.cancelled || autoRelease || !ctx.isLive()
  if (!ctx.isLive()) {
    // Sealed/retired connection: close frame without touching shared memory.
    record.pinnedRanges.delete(pending.rangeKey)
    ctx.slots.finishOutputCopy(slot, record, true)
    ctx.endNativeCopy()
    return
  }
  const ran = ctx.access.run(() => {
    if (pending.cancelled) {
      // Cancelled by RESET: emit no duplicate completion; free WRITING range now that copyTo settled.
      ctx.downloadArena.serviceAbortDownloadWrite(pending.slotId, pending.generation)
      record.pinnedRanges.delete(pending.rangeKey)
      ctx.slots.finishOutputCopy(slot, record, true)
      return undefined
    }
    if (ok) {
      ctx.downloadArena.serviceFinishDownloadWrite(pending.slotId, pending.generation)
      ctx.slots.finishOutputCopy(slot, record, shouldClose)
      ctx.emit({
        opcode: MediaReplyOpcode.READ_DONE,
        requestId: pending.requestId,
        status: 0,
        retryDisposition: RetryDisposition.NONE,
        meta: {
          codecId: slot.id,
          outputId: record.outputId,
          slotId: handle.slotId,
          generation: handle.generation,
          offset: handle.offset,
          length: handle.length,
          layout: layout ?? [],
        },
      })
      return undefined
    }
    ctx.downloadArena.serviceAbortDownloadWrite(pending.slotId, pending.generation)
    record.pinnedRanges.delete(pending.rangeKey)
    ctx.slots.finishOutputCopy(slot, record, shouldClose)
    ctx.emit({
      opcode: MediaReplyOpcode.READ_DONE,
      requestId: pending.requestId,
      status: MEDIA_ERRNO.io,
      retryDisposition: RetryDisposition.PERMANENT,
      meta: { codecId: slot.id, outputId: record.outputId },
    })
    return undefined
  })
  if (ran === ServiceRun.closed) {
    record.pinnedRanges.delete(pending.rangeKey)
    ctx.slots.finishOutputCopy(slot, record, true)
  }
  ctx.endNativeCopy()
}

/** Handles `RELEASE_FRAME`. */
export function handleReleaseFrame(ctx: CodecOpsContext, cmd: DecodedMediaCommand): void {
  const codecId = typeof cmd.meta.codecId === "number" ? cmd.meta.codecId : 0
  const outputId = typeof cmd.meta.outputId === "number" ? cmd.meta.outputId : 0
  const slot = ctx.slots.getSlot(ctx.connectionKey, codecId)
  if (!slot) {
    ctx.emit({
      opcode: MediaReplyOpcode.RELEASE_DONE,
      requestId: cmd.requestId,
      status: MEDIA_ERRNO.badf,
      retryDisposition: RetryDisposition.PERMANENT,
      meta: { codecId, outputId },
    })
    return
  }
  ctx.reapReleasedRanges(slot)
  const released = ctx.slots.releaseLiveOutput(slot, outputId)
  ctx.emit({
    opcode: MediaReplyOpcode.RELEASE_DONE,
    requestId: cmd.requestId,
    status: released ? 0 : MEDIA_ERRNO.badf,
    retryDisposition: released ? RetryDisposition.NONE : RetryDisposition.PERMANENT,
    meta: { codecId, outputId },
  })
}

/** Handles non-blocking `FLUSH`, keeping drain/control commands dispatchable while flushing. */
export function handleFlush(ctx: CodecOpsContext, cmd: DecodedMediaCommand): void {
  const codecId = typeof cmd.meta.codecId === "number" ? cmd.meta.codecId : 0
  const slot = ctx.slots.getSlot(ctx.connectionKey, codecId)
  const reply = (status: number, retryDisposition: RetryDisposition = RetryDisposition.NONE) => {
    ctx.emit({
      opcode: MediaReplyOpcode.FLUSH_DONE,
      requestId: cmd.requestId,
      status,
      retryDisposition,
      meta: { codecId },
    })
  }
  if (!slot) {
    reply(MEDIA_ERRNO.badf, RetryDisposition.PERMANENT)
    return
  }
  if (slot.state === MediaCodecState.FLUSHING) {
    reply(MEDIA_ERRNO.busy, RetryDisposition.RETRY_AFTER_DRAIN)
    return
  }
  if (slot.state === MediaCodecState.FAULTED) {
    reply(MEDIA_ERRNO.io, RetryDisposition.PERMANENT)
    return
  }
  if (slot.state !== MediaCodecState.CONFIGURED || !slot.instance) {
    reply(MEDIA_ERRNO.invalid, RetryDisposition.RECONFIGURE_REQUIRED)
    return
  }
  const expectedEpoch = slot.codecEpoch
  slot.state = MediaCodecState.FLUSHING
  slot.pendingFlush = {
    requestId: cmd.requestId,
    epoch: expectedEpoch,
    failedErrno: undefined,
    flushResolved: false,
  }
  let flushPromise: Promise<void>
  try {
    flushPromise = slot.instance.flush()
  } catch (error) {
    flushPromise = Promise.reject(error)
  }
  void flushPromise.then(
    () => {
      if (!ctx.isLive()) return
      ctx.access.run(() => {
        if (!ctx.isLive()) return undefined
        const pending = slot.pendingFlush
        if (!pending || pending.epoch !== expectedEpoch || slot.codecEpoch !== expectedEpoch)
          return undefined
        pending.flushResolved = true
        completeFlushIfDrained(ctx, slot, Date.now() + ctx.flushDrainTimeoutMs)
        return undefined
      })
    },
    () => {
      if (!ctx.isLive()) return
      ctx.access.run(() => {
        if (!ctx.isLive()) return undefined
        const pending = slot.pendingFlush
        if (!pending || pending.epoch !== expectedEpoch || slot.codecEpoch !== expectedEpoch)
          return undefined
        slot.pendingFlush = undefined
        const errno = pending.failedErrno ?? MEDIA_ERRNO.io
        if (slot.state !== MediaCodecState.FAULTED) {
          faultCodecSlot(ctx, slot, errno, "Codec flush failed")
        }
        reply(errno, RetryDisposition.PERMANENT)
        return undefined
      })
    },
  )
}

/** Pumps queued encoded chunks into `downloadArena` and finalizes `FLUSH` once drained or timed out. */
export function pumpSlotEncodedOutputs(ctx: CodecOpsContext, slot: MediaCodecSlot): void {
  ctx.reapReleasedRanges(slot)
  if (slot.state === MediaCodecState.FAULTED || slot.state === MediaCodecState.CLOSED) {
    ctx.slots.dropQueuedEncoded(slot)
    return
  }
  while (slot.queuedEncoded.length > 0) {
    const next = slot.queuedEncoded[0]!
    const alloc = ctx.downloadArena.serviceBeginDownloadWrite(next.bytes.byteLength, slot.id)
    if (!alloc) break
    slot.queuedEncoded.shift()
    try {
      alloc.view.set(next.bytes)
      ctx.downloadArena.serviceFinishDownloadWrite(alloc.handle.slotId, alloc.handle.generation)
      slot.publishedEncodedRanges.add(rangeKeyOf(alloc.handle.slotId, alloc.handle.generation))
      ctx.emit({
        opcode: MediaReplyOpcode.OUTPUT_CHUNK,
        requestId: 0,
        status: 0,
        retryDisposition: RetryDisposition.NONE,
        meta: {
          codecId: slot.id,
          chunkType: next.chunkType,
          timestamp: next.timestamp,
          duration: next.duration,
          byteLength: next.bytes.byteLength,
          slotId: alloc.handle.slotId,
          generation: alloc.handle.generation,
          offset: alloc.handle.offset,
          ...(next.decoderConfigDescription
            ? { decoderConfigDescription: next.decoderConfigDescription }
            : {}),
        },
      })
    } finally {
      next.releaseCredit()
    }
  }
}

/** Wakes a program that waits after `EAGAIN`, whatever made the room. */
export function announceRoom(ctx: CodecOpsContext, slot: MediaCodecSlot): void {
  const ready = ctx.slots.takeReady(slot, {
    stagingBytes: ctx.credit.availableStagingBytes,
    hasDownloadRoom: (bytes) => ctx.downloadArena.serviceHasDownloadRoom(bytes),
  })
  if (ready) emitReady(ctx, slot.id)
}

/** Wakes a program that waits because too many probes were open. It isn't about one codec. */
export function announceProbeRoom(ctx: CodecOpsContext): void {
  if (ctx.slots.takeProbeReady(ctx.connectionKey)) emitReady(ctx, NO_CODEC_ID)
}

function emitReady(ctx: CodecOpsContext, codecId: number): void {
  ctx.emit({
    opcode: MediaReplyOpcode.CODEC_READY,
    requestId: 0,
    status: 0,
    retryDisposition: RetryDisposition.NONE,
    meta: { codecId },
  })
}

function completeFlushIfDrained(
  ctx: CodecOpsContext,
  slot: MediaCodecSlot,
  deadlineMs: number,
): void {
  const pending = slot.pendingFlush
  if (!pending || !pending.flushResolved) return
  if (pending.failedErrno !== undefined) {
    slot.pendingFlush = undefined
    ctx.emit({
      opcode: MediaReplyOpcode.FLUSH_DONE,
      requestId: pending.requestId,
      status: pending.failedErrno,
      retryDisposition: RetryDisposition.PERMANENT,
      meta: { codecId: slot.id },
    })
    return
  }
  pumpSlotEncodedOutputs(ctx, slot)
  if (slot.queuedEncoded.length === 0) {
    slot.pendingFlush = undefined
    slot.state = MediaCodecState.CONFIGURED
    slot.needsKeyFrame = slot.kind === MediaCodecKind.VIDEO_DECODER
    ctx.emit({
      opcode: MediaReplyOpcode.FLUSH_DONE,
      requestId: pending.requestId,
      status: 0,
      retryDisposition: RetryDisposition.NONE,
      meta: { codecId: slot.id },
    })
    return
  }
  if (Date.now() >= deadlineMs) {
    slot.pendingFlush = undefined
    faultCodecSlot(ctx, slot, MEDIA_ERRNO.nospc, "Timed out draining encoded outputs during flush")
    ctx.emit({
      opcode: MediaReplyOpcode.FLUSH_DONE,
      requestId: pending.requestId,
      status: MEDIA_ERRNO.nospc,
      retryDisposition: RetryDisposition.PERMANENT,
      meta: { codecId: slot.id },
    })
    return
  }
  const capturedEpoch = pending.epoch
  setTimeout(() => {
    if (!ctx.isLive()) return
    ctx.access.run(() => {
      if (!ctx.isLive() || slot.codecEpoch !== capturedEpoch) return undefined
      completeFlushIfDrained(ctx, slot, deadlineMs)
      return undefined
    })
  }, 5)
}

/**
 * Handles `RESET` for a single codec slot:
 * - Leaves sibling codecs untouched
 * - Completes every invalidated pending `requestId` once with `-ECANCELED` BEFORE emitting `RESET_DONE`
 */
export function handleReset(ctx: CodecOpsContext, cmd: DecodedMediaCommand): void {
  const codecId = typeof cmd.meta.codecId === "number" ? cmd.meta.codecId : 0
  const slot = ctx.slots.getSlot(ctx.connectionKey, codecId)
  if (!slot) {
    ctx.emit({
      opcode: MediaReplyOpcode.RESET_DONE,
      requestId: cmd.requestId,
      status: MEDIA_ERRNO.badf,
      retryDisposition: RetryDisposition.PERMANENT,
      meta: { codecId },
    })
    return
  }
  if (slot.state === MediaCodecState.FAULTED) {
    ctx.emit({
      opcode: MediaReplyOpcode.RESET_DONE,
      requestId: cmd.requestId,
      status: MEDIA_ERRNO.io,
      retryDisposition: RetryDisposition.PERMANENT,
      meta: { codecId },
    })
    return
  }
  abortCodecUploads(ctx.uploads, codecId)
  const cancelled = ctx.slots.resetSlot(slot, (s, g) =>
    ctx.downloadArena.serviceInvalidateReadyDownload(s, g),
  )
  for (const cancelledId of cancelled) {
    ctx.emit({
      opcode: MediaReplyOpcode.CODEC_ERROR,
      requestId: cancelledId,
      status: MEDIA_ERRNO.canceled,
      retryDisposition: RetryDisposition.NONE,
      meta: { codecId, cancelledByReset: true },
    })
  }
  ctx.emit({
    opcode: MediaReplyOpcode.RESET_DONE,
    requestId: cmd.requestId,
    status: 0,
    retryDisposition: RetryDisposition.NONE,
    meta: { codecId, codecEpoch: slot.codecEpoch },
  })
}

/** Handles `CODEC_CLOSE`. */
export function handleCodecClose(ctx: CodecOpsContext, cmd: DecodedMediaCommand): void {
  const codecId = typeof cmd.meta.codecId === "number" ? cmd.meta.codecId : 0
  const slot = ctx.slots.getSlot(ctx.connectionKey, codecId)
  if (!slot) {
    ctx.emit({
      opcode: MediaReplyOpcode.CODEC_CLOSED,
      requestId: cmd.requestId,
      status: MEDIA_ERRNO.badf,
      retryDisposition: RetryDisposition.PERMANENT,
      meta: { codecId },
    })
    return
  }
  abortCodecUploads(ctx.uploads, codecId)
  const cancelled = ctx.slots.closeSlot(slot, (s, g) =>
    ctx.downloadArena.serviceInvalidateReadyDownload(s, g),
  )
  for (const cancelledId of cancelled) {
    ctx.emit({
      opcode: MediaReplyOpcode.CODEC_ERROR,
      requestId: cancelledId,
      status: MEDIA_ERRNO.canceled,
      retryDisposition: RetryDisposition.NONE,
      meta: { codecId, cancelledByClose: true },
    })
  }
  ctx.emit({
    opcode: MediaReplyOpcode.CODEC_CLOSED,
    requestId: cmd.requestId,
    status: 0,
    retryDisposition: RetryDisposition.NONE,
    meta: { codecId },
  })
}
