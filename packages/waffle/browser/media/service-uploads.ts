import {
  isSupportedAudioSampleFormat,
  readOptionalRect,
  validateAudioLayout,
  validateVideoPlaneLayout,
  type AudioDataLike,
  type MediaCodecEnvironment,
  type MediaPlaneLayout,
  type MediaRect,
  type VideoFrameLike,
} from "./codecs.js"
import type { PartitionedMediaCredit } from "./credit.js"
import {
  MEDIA_ERRNO,
  MediaCodecKind,
  MediaReplyOpcode,
  RetryDisposition,
  type MediaArenaHandle,
} from "./protocol.js"
import {
  MediaCodecState,
  safeCloseResource,
  type MediaCodecSlot,
  type MediaSlotTable,
} from "./slots.js"
import type { DecodedMediaCommand, EncodeMediaReplyInput } from "./wire.js"
import type { MediaArena } from "./arena.js"

interface ByteInterval {
  readonly start: number
  readonly end: number
}

export interface StagedFrameUpload {
  readonly uploadId: number
  readonly codecId: number
  readonly kind: "video" | "audio"
  readonly format: string
  readonly totalBytes: number
  readonly timestamp: number
  readonly duration: number | undefined
  readonly keyFrame: boolean
  readonly codedWidth: number
  readonly codedHeight: number
  readonly visibleRect: MediaRect | undefined
  readonly planes: readonly MediaPlaneLayout[]
  readonly sampleRate: number
  readonly numberOfFrames: number
  readonly numberOfChannels: number
  readonly bytes: Uint8Array
  readonly intervals: ByteInterval[]
  receivedBytes: number
  readonly releaseCredit: () => void
}

export interface UploadDispatchContext {
  readonly connectionKey: string
  readonly uploadArena: MediaArena
  readonly credit: PartitionedMediaCredit
  readonly slots: MediaSlotTable
  readonly env: MediaCodecEnvironment
  readonly uploads: Map<number, StagedFrameUpload>
  readonly emit: (reply: EncodeMediaReplyInput) => boolean
  readonly reapReleasedRanges: (slot: MediaCodecSlot) => void
  readonly failCodec: (slot: MediaCodecSlot, errno: number, message: string) => void
}

function readOptionalPlanes(value: unknown): MediaPlaneLayout[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: MediaPlaneLayout[] = []
  for (const item of value) {
    if (typeof item !== "object" || item === null) return undefined
    const obj = item as Record<string, unknown>
    if (typeof obj.offset !== "number" || typeof obj.stride !== "number") return undefined
    out.push({ offset: obj.offset, stride: obj.stride })
  }
  return out
}

function readArenaHandle(meta: Record<string, unknown>): MediaArenaHandle | undefined {
  const slotId = meta.slotId
  const generation = meta.generation
  const offset = meta.offset
  const length = meta.length
  if (
    typeof slotId !== "number" ||
    typeof generation !== "number" ||
    typeof offset !== "number" ||
    typeof length !== "number"
  )
    return undefined
  return { slotId, generation, offset, length }
}

function addNonOverlappingInterval(
  intervals: ByteInterval[],
  start: number,
  length: number,
  totalBytes: number,
): boolean {
  if (!Number.isInteger(start) || !Number.isInteger(length) || start < 0 || length < 0) return false
  if (start > totalBytes || length > totalBytes - start) return false
  if (length === 0) return true
  const end = start + length
  for (const existing of intervals) {
    if (start < existing.end && end > existing.start) return false
  }
  intervals.push({ start, end })
  return true
}

function encodeRawBuffer(
  ctx: UploadDispatchContext,
  slot: MediaCodecSlot,
  raw: Uint8Array,
  params: {
    readonly format: string
    readonly timestamp: number
    readonly duration?: number
    readonly keyFrame: boolean
    readonly codedWidth?: number
    readonly codedHeight?: number
    readonly visibleRect?: MediaRect
    readonly planes?: readonly MediaPlaneLayout[]
    readonly sampleRate?: number
    readonly numberOfFrames?: number
    readonly numberOfChannels?: number
  },
):
  | { readonly ok: true }
  | { readonly ok: false; readonly errno: number; readonly retry: RetryDisposition } {
  if (slot.kind === MediaCodecKind.VIDEO_ENCODER) {
    return encodeVideoBuffer(ctx, slot, raw, params)
  }
  return encodeAudioBuffer(ctx, slot, raw, params)
}

function encodeVideoBuffer(
  ctx: UploadDispatchContext,
  slot: MediaCodecSlot,
  raw: Uint8Array,
  params: {
    readonly format: string
    readonly timestamp: number
    readonly duration?: number
    readonly keyFrame: boolean
    readonly codedWidth?: number
    readonly codedHeight?: number
    readonly visibleRect?: MediaRect
    readonly planes?: readonly MediaPlaneLayout[]
  },
):
  | { readonly ok: true }
  | { readonly ok: false; readonly errno: number; readonly retry: RetryDisposition } {
  const VideoFrameCtor = ctx.env.VideoFrame
  if (!VideoFrameCtor || !slot.instance?.encode) {
    return { ok: false, errno: MEDIA_ERRNO.notsup, retry: RetryDisposition.PERMANENT }
  }
  let frame: VideoFrameLike | undefined
  try {
    const init: Record<string, unknown> = {
      format: params.format,
      codedWidth: params.codedWidth,
      codedHeight: params.codedHeight,
      timestamp: params.timestamp,
      layout: params.planes,
    }
    if (params.duration !== undefined) init.duration = params.duration
    if (params.visibleRect !== undefined) init.visibleRect = params.visibleRect
    frame = new VideoFrameCtor(raw, init)
    slot.instance.encode(frame, { keyFrame: params.keyFrame })
    return { ok: true }
  } catch {
    return { ok: false, errno: MEDIA_ERRNO.io, retry: RetryDisposition.PERMANENT }
  } finally {
    if (frame) safeCloseResource(frame)
  }
}

function encodeAudioBuffer(
  ctx: UploadDispatchContext,
  slot: MediaCodecSlot,
  raw: Uint8Array,
  params: {
    readonly format: string
    readonly timestamp: number
    readonly sampleRate?: number
    readonly numberOfFrames?: number
    readonly numberOfChannels?: number
  },
):
  | { readonly ok: true }
  | { readonly ok: false; readonly errno: number; readonly retry: RetryDisposition } {
  const AudioDataCtor = ctx.env.AudioData
  if (!AudioDataCtor || !slot.instance?.encode) {
    return { ok: false, errno: MEDIA_ERRNO.notsup, retry: RetryDisposition.PERMANENT }
  }
  let data: AudioDataLike | undefined
  try {
    data = new AudioDataCtor({
      format: params.format,
      sampleRate: params.sampleRate,
      numberOfFrames: params.numberOfFrames,
      numberOfChannels: params.numberOfChannels,
      timestamp: params.timestamp,
      data: raw,
    })
    slot.instance.encode(data)
    return { ok: true }
  } catch {
    return { ok: false, errno: MEDIA_ERRNO.io, retry: RetryDisposition.PERMANENT }
  } finally {
    if (data) safeCloseResource(data)
  }
}

/** Handles `SUBMIT_FRAME` reading directly from `uploadArena` and always returning slot ownership. */
export function handleSubmitFrame(ctx: UploadDispatchContext, cmd: DecodedMediaCommand): void {
  const handle = readArenaHandle(cmd.meta)
  const codecId = typeof cmd.meta.codecId === "number" ? cmd.meta.codecId : 0
  const releasedSlot = handle?.slotId ?? 0
  const releasedGen = handle?.generation ?? 0
  const reply = (status: number, retryDisposition: RetryDisposition = RetryDisposition.NONE) => {
    ctx.emit({
      opcode: MediaReplyOpcode.SUBMIT_ACK,
      requestId: cmd.requestId,
      status,
      retryDisposition,
      releasedArenaSlot: releasedSlot,
      releasedArenaGen: releasedGen,
      meta: { codecId },
    })
  }
  const consume = () => {
    if (handle) ctx.uploadArena.serviceConsumeUpload(handle.slotId, handle.generation)
  }
  if (!handle) {
    reply(MEDIA_ERRNO.invalid, RetryDisposition.PERMANENT)
    return
  }
  const slot = ctx.slots.getSlot(ctx.connectionKey, codecId)
  if (!slot) {
    consume()
    reply(MEDIA_ERRNO.badf, RetryDisposition.PERMANENT)
    return
  }
  const admission = ctx.slots.admitCodecInput(
    slot,
    ctx.reapReleasedRanges,
    undefined,
    ctx.credit.availableStagingBytes,
  )
  if (!admission.ok) {
    consume()
    reply(admission.errno, admission.retryDisposition)
    return
  }
  const view = ctx.uploadArena.serviceClaimUpload(handle)
  if (!view) {
    consume()
    reply(MEDIA_ERRNO.badf, RetryDisposition.PERMANENT)
    return
  }
  try {
    const validated = validateDirectFrameMeta(slot, cmd.meta, view.byteLength)
    if (!validated.ok) {
      reply(validated.errno, RetryDisposition.PERMANENT)
      return
    }
    const result = encodeRawBuffer(ctx, slot, view, validated.params)
    if (!result.ok) {
      reply(result.errno, result.retry)
      return
    }
    reply(0, RetryDisposition.NONE)
  } finally {
    consume()
  }
}

function parseAudioMeta(meta: Record<string, unknown>):
  | {
      readonly ok: true
      readonly format: string
      readonly sampleRate: number
      readonly numberOfFrames: number
      readonly numberOfChannels: number
      readonly totalBytes: number
    }
  | { readonly ok: false; readonly errno: number } {
  if (!isSupportedAudioSampleFormat(meta.format)) return { ok: false, errno: MEDIA_ERRNO.invalid }
  const sampleRate = typeof meta.sampleRate === "number" ? meta.sampleRate : 0
  const numberOfFrames = typeof meta.numberOfFrames === "number" ? meta.numberOfFrames : 0
  const numberOfChannels = typeof meta.numberOfChannels === "number" ? meta.numberOfChannels : 0
  const checked = validateAudioLayout(meta.format, numberOfFrames, numberOfChannels)
  if (!checked.ok || sampleRate <= 0) return { ok: false, errno: MEDIA_ERRNO.invalid }
  return {
    ok: true,
    format: meta.format,
    sampleRate,
    numberOfFrames,
    numberOfChannels,
    totalBytes: checked.totalBytes,
  }
}

function parseVideoMeta(meta: Record<string, unknown>):
  | {
      readonly ok: true
      readonly format: string
      readonly codedWidth: number
      readonly codedHeight: number
      readonly visibleRect: MediaRect | undefined
      readonly planes: readonly MediaPlaneLayout[]
      readonly totalBytes: number
    }
  | { readonly ok: false; readonly errno: number } {
  const codedWidth = typeof meta.codedWidth === "number" ? meta.codedWidth : 0
  const codedHeight = typeof meta.codedHeight === "number" ? meta.codedHeight : 0
  const visibleRect = readOptionalRect(meta.visibleRect)
  const planes = readOptionalPlanes(meta.planeLayouts)
  const checked = validateVideoPlaneLayout(
    meta.format,
    codedWidth,
    codedHeight,
    planes,
    visibleRect,
  )
  if (!checked.ok) return { ok: false, errno: MEDIA_ERRNO.invalid }
  return {
    ok: true,
    format: meta.format as string,
    codedWidth,
    codedHeight,
    visibleRect,
    planes: checked.planes,
    totalBytes: checked.totalBytes,
  }
}

function validateDirectFrameMeta(
  slot: MediaCodecSlot,
  meta: Record<string, unknown>,
  byteLength: number,
):
  | {
      readonly ok: true
      readonly params: {
        readonly format: string
        readonly timestamp: number
        readonly duration?: number
        readonly keyFrame: boolean
        readonly codedWidth?: number
        readonly codedHeight?: number
        readonly visibleRect?: MediaRect
        readonly planes?: readonly MediaPlaneLayout[]
        readonly sampleRate?: number
        readonly numberOfFrames?: number
        readonly numberOfChannels?: number
      }
    }
  | { readonly ok: false; readonly errno: number } {
  const timestamp = typeof meta.timestamp === "number" ? meta.timestamp : 0
  const duration = typeof meta.duration === "number" ? meta.duration : undefined
  const keyFrame = Boolean(meta.keyFrame)
  if (slot.kind === MediaCodecKind.VIDEO_ENCODER) {
    const video = parseVideoMeta(meta)
    if (!video.ok || video.totalBytes > byteLength) return { ok: false, errno: MEDIA_ERRNO.invalid }
    return {
      ok: true,
      params: {
        format: video.format,
        timestamp,
        duration,
        keyFrame,
        codedWidth: video.codedWidth,
        codedHeight: video.codedHeight,
        visibleRect: video.visibleRect,
        planes: video.planes,
      },
    }
  }
  if (slot.kind === MediaCodecKind.AUDIO_ENCODER) {
    const audio = parseAudioMeta(meta)
    if (!audio.ok || audio.totalBytes > byteLength) return { ok: false, errno: MEDIA_ERRNO.invalid }
    return {
      ok: true,
      params: {
        format: audio.format,
        timestamp,
        keyFrame: false,
        sampleRate: audio.sampleRate,
        numberOfFrames: audio.numberOfFrames,
        numberOfChannels: audio.numberOfChannels,
      },
    }
  }
  return { ok: false, errno: MEDIA_ERRNO.invalid }
}

/** Handles `BEGIN_FRAME_UPLOAD` with permanent `-EFBIG` above 30 MiB and retryable `-EAGAIN`. */
export function handleBeginFrameUpload(ctx: UploadDispatchContext, cmd: DecodedMediaCommand): void {
  const codecId = typeof cmd.meta.codecId === "number" ? cmd.meta.codecId : 0
  const uploadId = typeof cmd.meta.uploadId === "number" ? cmd.meta.uploadId : 0
  const reply = (status: number, retryDisposition: RetryDisposition = RetryDisposition.NONE) => {
    ctx.emit({
      opcode: MediaReplyOpcode.UPLOAD_READY,
      requestId: cmd.requestId,
      status,
      retryDisposition,
      meta: { codecId, uploadId },
    })
  }
  if (!Number.isInteger(uploadId) || uploadId <= 0 || ctx.uploads.has(uploadId)) {
    reply(MEDIA_ERRNO.invalid, RetryDisposition.PERMANENT)
    return
  }
  const slot = ctx.slots.getSlot(ctx.connectionKey, codecId)
  if (!slot) {
    reply(MEDIA_ERRNO.badf, RetryDisposition.PERMANENT)
    return
  }
  if (slot.state === MediaCodecState.FLUSHING) {
    reply(MEDIA_ERRNO.busy, RetryDisposition.RETRY_AFTER_DRAIN)
    return
  }
  if (slot.state !== MediaCodecState.CONFIGURED) {
    reply(MEDIA_ERRNO.invalid, RetryDisposition.RECONFIGURE_REQUIRED)
    return
  }
  const spec = parseUploadSpec(slot, cmd.meta)
  if (!spec.ok) {
    reply(spec.errno, RetryDisposition.PERMANENT)
    return
  }
  if (spec.totalBytes > ctx.credit.maxStagingBytes) {
    reply(MEDIA_ERRNO.fbig, RetryDisposition.PERMANENT)
    return
  }
  const releaseCredit = ctx.credit.tryReserveStaging(spec.totalBytes)
  if (!releaseCredit) {
    ctx.slots.refuseUpload(slot, spec.totalBytes)
    reply(MEDIA_ERRNO.again, RetryDisposition.RETRY_AFTER_DRAIN)
    return
  }
  let bytes: Uint8Array
  try {
    bytes = new Uint8Array(spec.totalBytes)
  } catch {
    releaseCredit()
    reply(MEDIA_ERRNO.nomem, RetryDisposition.RETRY_AFTER_DRAIN)
    return
  }
  ctx.uploads.set(uploadId, {
    uploadId,
    codecId,
    kind: spec.kind,
    format: spec.format,
    totalBytes: spec.totalBytes,
    timestamp: spec.timestamp,
    duration: spec.duration,
    keyFrame: spec.keyFrame,
    codedWidth: spec.codedWidth,
    codedHeight: spec.codedHeight,
    visibleRect: spec.visibleRect,
    planes: spec.planes,
    sampleRate: spec.sampleRate,
    numberOfFrames: spec.numberOfFrames,
    numberOfChannels: spec.numberOfChannels,
    bytes,
    intervals: [],
    receivedBytes: 0,
    releaseCredit,
  })
  reply(0, RetryDisposition.NONE)
}

function parseUploadSpec(
  slot: MediaCodecSlot,
  meta: Record<string, unknown>,
):
  | {
      readonly ok: true
      readonly kind: "video" | "audio"
      readonly format: string
      readonly totalBytes: number
      readonly timestamp: number
      readonly duration: number | undefined
      readonly keyFrame: boolean
      readonly codedWidth: number
      readonly codedHeight: number
      readonly visibleRect: MediaRect | undefined
      readonly planes: readonly MediaPlaneLayout[]
      readonly sampleRate: number
      readonly numberOfFrames: number
      readonly numberOfChannels: number
    }
  | { readonly ok: false; readonly errno: number } {
  const declaredTotal = typeof meta.totalBytes === "number" ? meta.totalBytes : -1
  const timestamp = typeof meta.timestamp === "number" ? meta.timestamp : 0
  const duration = typeof meta.duration === "number" ? meta.duration : undefined
  const keyFrame = Boolean(meta.keyFrame)
  if (slot.kind === MediaCodecKind.VIDEO_ENCODER) {
    const video = parseVideoMeta(meta)
    if (!video.ok) return { ok: false, errno: MEDIA_ERRNO.invalid }
    const totalBytes = declaredTotal >= 0 ? declaredTotal : video.totalBytes
    if (!Number.isSafeInteger(totalBytes) || totalBytes < video.totalBytes)
      return { ok: false, errno: MEDIA_ERRNO.invalid }
    return {
      ok: true,
      kind: "video",
      format: video.format,
      totalBytes,
      timestamp,
      duration,
      keyFrame,
      codedWidth: video.codedWidth,
      codedHeight: video.codedHeight,
      visibleRect: video.visibleRect,
      planes: video.planes,
      sampleRate: 0,
      numberOfFrames: 0,
      numberOfChannels: 0,
    }
  }
  if (slot.kind === MediaCodecKind.AUDIO_ENCODER) {
    const audio = parseAudioMeta(meta)
    if (!audio.ok) return { ok: false, errno: MEDIA_ERRNO.invalid }
    const totalBytes = declaredTotal >= 0 ? declaredTotal : audio.totalBytes
    if (!Number.isSafeInteger(totalBytes) || totalBytes < audio.totalBytes)
      return { ok: false, errno: MEDIA_ERRNO.invalid }
    return {
      ok: true,
      kind: "audio",
      format: audio.format,
      totalBytes,
      timestamp,
      duration,
      keyFrame: false,
      codedWidth: 0,
      codedHeight: 0,
      visibleRect: undefined,
      planes: [],
      sampleRate: audio.sampleRate,
      numberOfFrames: audio.numberOfFrames,
      numberOfChannels: audio.numberOfChannels,
    }
  }
  return { ok: false, errno: MEDIA_ERRNO.invalid }
}

/**
 * Handles `UPLOAD_FRAME_STRIP`. On `final: true`, routes through the exact same
 * `admitCodecInput(slot)` gate as `SUBMIT_FRAME`, aborting and freeing staging credit on rejection.
 */
export function handleUploadFrameStrip(ctx: UploadDispatchContext, cmd: DecodedMediaCommand): void {
  const codecId = typeof cmd.meta.codecId === "number" ? cmd.meta.codecId : 0
  const uploadId = typeof cmd.meta.uploadId === "number" ? cmd.meta.uploadId : 0
  const dstOffset = typeof cmd.meta.dstOffset === "number" ? cmd.meta.dstOffset : -1
  const isFinal = Boolean(cmd.meta.final)
  const handle = readArenaHandle(cmd.meta)
  const releasedSlot = handle?.slotId ?? 0
  const releasedGen = handle?.generation ?? 0

  const reply = (status: number, retryDisposition: RetryDisposition = RetryDisposition.NONE) => {
    ctx.emit({
      opcode: MediaReplyOpcode.STRIP_ACK,
      requestId: cmd.requestId,
      status,
      retryDisposition,
      releasedArenaSlot: releasedSlot,
      releasedArenaGen: releasedGen,
      meta: { codecId, uploadId },
    })
  }
  const consume = () => {
    if (handle) ctx.uploadArena.serviceConsumeUpload(handle.slotId, handle.generation)
  }

  const upload = ctx.uploads.get(uploadId)
  if (!handle || !upload || upload.codecId !== codecId) {
    consume()
    reply(MEDIA_ERRNO.badf, RetryDisposition.PERMANENT)
    return
  }
  const view = ctx.uploadArena.serviceClaimUpload(handle)
  if (!view) {
    consume()
    reply(MEDIA_ERRNO.badf, RetryDisposition.PERMANENT)
    return
  }
  try {
    if (
      !addNonOverlappingInterval(upload.intervals, dstOffset, view.byteLength, upload.totalBytes)
    ) {
      reply(MEDIA_ERRNO.invalid, RetryDisposition.PERMANENT)
      return
    }
    if (view.byteLength > 0) upload.bytes.set(view, dstOffset)
    upload.receivedBytes += view.byteLength
  } finally {
    consume()
  }

  if (!isFinal) {
    reply(0, RetryDisposition.NONE)
    return
  }
  // Final strip: remove upload and guarantee staging credit release on every path.
  ctx.uploads.delete(uploadId)
  try {
    if (upload.receivedBytes !== upload.totalBytes) {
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
      undefined,
      ctx.credit.availableStagingBytes + upload.totalBytes,
    )
    if (!admission.ok) {
      reply(admission.errno, admission.retryDisposition)
      return
    }
    const result = encodeRawBuffer(ctx, slot, upload.bytes, {
      format: upload.format,
      timestamp: upload.timestamp,
      duration: upload.duration,
      keyFrame: upload.keyFrame,
      codedWidth: upload.codedWidth,
      codedHeight: upload.codedHeight,
      visibleRect: upload.visibleRect,
      planes: upload.planes,
      sampleRate: upload.sampleRate,
      numberOfFrames: upload.numberOfFrames,
      numberOfChannels: upload.numberOfChannels,
    })
    if (!result.ok) {
      reply(result.errno, result.retry)
      return
    }
    reply(0, RetryDisposition.NONE)
  } finally {
    upload.releaseCredit()
  }
}

/** Handles `ABORT_FRAME_UPLOAD`, immediately releasing staging credit and optional upload slot. */
export function handleAbortFrameUpload(ctx: UploadDispatchContext, cmd: DecodedMediaCommand): void {
  const codecId = typeof cmd.meta.codecId === "number" ? cmd.meta.codecId : 0
  const uploadId = typeof cmd.meta.uploadId === "number" ? cmd.meta.uploadId : 0
  const handle = readArenaHandle(cmd.meta)
  if (handle) ctx.uploadArena.serviceConsumeUpload(handle.slotId, handle.generation)
  const existing = ctx.uploads.get(uploadId)
  if (existing && (codecId === 0 || existing.codecId === codecId)) {
    ctx.uploads.delete(uploadId)
    existing.releaseCredit()
  }
  ctx.emit({
    opcode: MediaReplyOpcode.ABORT_ACK,
    requestId: cmd.requestId,
    status: 0,
    retryDisposition: RetryDisposition.NONE,
    releasedArenaSlot: handle?.slotId ?? 0,
    releasedArenaGen: handle?.generation ?? 0,
    meta: { codecId, uploadId },
  })
}

export function abortCodecUploads(uploads: Map<number, StagedFrameUpload>, codecId: number): void {
  for (const [id, entry] of Array.from(uploads)) {
    if (entry.codecId !== codecId) continue
    uploads.delete(id)
    entry.releaseCredit()
  }
}

export function abortAllUploads(uploads: Map<number, StagedFrameUpload>): void {
  for (const [id, entry] of Array.from(uploads)) {
    uploads.delete(id)
    entry.releaseCredit()
  }
}
