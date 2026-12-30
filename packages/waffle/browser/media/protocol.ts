import { objectFreeze } from "../../proc/intrinsics/core.js"
import {
  EAGAIN,
  EBADF,
  EBUSY,
  ECANCELED,
  EFBIG,
  EINTR,
  EINVAL,
  EIO,
  EMFILE,
  ENOBUFS,
  ENODEV,
  ENOMEM,
  ENOSPC,
  ENOTSUP,
  EPIPE,
} from "../../core/control/errno.js"
import {
  GPU_COMMAND_HEADER_BYTES,
  GPU_COMPLETION_HEADER_BYTES,
  GPU_RECORD_ALIGN,
  GPU_RECORD_LENGTH_OFFSET,
} from "../display/generated/graphics-layout.js"

/** Fixed-length ring, arena, credit, and concurrency limits for `browser/media`. */
export const MEDIA_LIMITS = objectFreeze({
  serviceBytes: 32 * 1024 * 1024,
  scratchReserveBytes: 1 * 1024 * 1024,
  maxConnections: 16,
  bulkAssemblyCapBytes: 512 * 1024,
  smallControlReserveBytes: 512 * 1024,
  smallControlMaxBytes: 4 * 1024,
  transportReserveBytes: 2 * 1024 * 1024,
  maxUsableStagingBytes: 30 * 1024 * 1024,
  defaultCommandBytes: 256 * 1024,
  defaultReplyBytes: 64 * 1024,
  defaultUploadArenaBytes: 2 * 1024 * 1024,
  minUploadArenaBytes: 1 * 1024 * 1024,
  maxUploadArenaBytes: 4 * 1024 * 1024,
  defaultDownloadArenaBytes: 4 * 1024 * 1024,
  minDownloadArenaBytes: 2 * 1024 * 1024,
  maxDownloadArenaBytes: 8 * 1024 * 1024,
  maxCodecsPerConnection: 16,
  maxCodecsRuntime: 32,
  maxPendingProbesPerConnection: 16,
  maxPendingProbesRuntime: 32,
  maxHeldOutputsBounded: 4,
  maxHeldOutputsUnbounded: 8,
  maxInFlightBoundedCap: 8,
  /**
   * Decoded frames one decoder may have open. A program that stops at `EAGAIN` can't reach it: it
   * holds at most 7, sends at most 8 more, and a decoder keeps at most 16 to put them in order
   * (H.264 and HEVC) and 16 that it decodes at the same time (FFmpeg and Chromium). That makes 47.
   */
  maxNativeOutputs: 48,
  /**
   * Decoded sound one decoder may have open. It counts bytes, because one chunk can give hundreds
   * of outputs: WebKit on Apple systems cuts mono sound into pieces of 2048 samples. A program that
   * stops at `EAGAIN` can't reach it. An accepted chunk gives at most 2 MiB: a chunk has less than
   * 512 KiB (`bulkAssemblyCapBytes`), and PCM grows at most four times, from 8-bit samples to
   * 32-bit floats. The other codecs have one packet in a chunk, and the largest is a FLAC frame
   * with 65535 samples in 8 channels, also 2 MiB. `soundDecoderConfig` keeps a browser from
   * converting packets to a higher rate or more channels than the stream can have. The program
   * holds at most 7 outputs and sends at most 8 more chunks, and browsers decode one chunk while
   * the outputs of the one before are on their way. That makes 17 chunks. Each has room for one
   * more output of the smallest size that counts.
   */
  maxNativeAudioBytes: 17 * (2 * 1024 * 1024 + 4096),
  /** What a sound output counts at least, so that a decoder can't open very many tiny ones. */
  minNativeAudioOutputBytes: 4096,
  /** Replies that wait for room in the reply ring before a connection's commands wait too. */
  maxUnsentReplyBytes: 256 * 1024,
  defaultFlushDrainTimeoutMs: 5000,
  defaultJoinTimeoutMs: 2000,
  defaultRetireTimeoutMs: 5000,
} as const)

/** Command opcodes strictly disjoint from 0 (padding) and `GPU_CHUNK_OPCODE` (4100). */
export const MediaCommandOpcode = objectFreeze({
  PROBE: 5001,
  CODEC_OPEN: 5002,
  CODEC_CONFIGURE: 5003,
  SUBMIT_CHUNK: 5004,
  SUBMIT_FRAME: 5005,
  BEGIN_FRAME_UPLOAD: 5006,
  UPLOAD_FRAME_STRIP: 5007,
  ABORT_FRAME_UPLOAD: 5008,
  READ_FRAME: 5009,
  RELEASE_FRAME: 5010,
  FLUSH: 5011,
  RESET: 5012,
  CODEC_CLOSE: 5013,
} as const)
export type MediaCommandOpcode = (typeof MediaCommandOpcode)[keyof typeof MediaCommandOpcode]

/** Completion opcodes emitted on the reply `RecordRing`. */
export const MediaReplyOpcode = objectFreeze({
  PROBE_RESULT: 5101,
  OPEN_CODEC: 5102,
  CONFIGURE_DONE: 5103,
  SUBMIT_ACK: 5104,
  UPLOAD_READY: 5105,
  STRIP_ACK: 5106,
  ABORT_ACK: 5107,
  OUTPUT_VIDEO_FRAME: 5108,
  OUTPUT_AUDIO_DATA: 5109,
  OUTPUT_CHUNK: 5110,
  READ_DONE: 5111,
  RELEASE_DONE: 5112,
  FLUSH_DONE: 5113,
  RESET_DONE: 5114,
  CODEC_CLOSED: 5115,
  CODEC_ERROR: 5116,
  CLOSED: 5117,
  CODEC_READY: 5118,
} as const)
export type MediaReplyOpcode = (typeof MediaReplyOpcode)[keyof typeof MediaReplyOpcode]

/** Correlated completion retry disposition reported on every reply record. */
export const RetryDisposition = objectFreeze({
  NONE: 0,
  RETRY_AFTER_DRAIN: 1,
  RECONFIGURE_REQUIRED: 2,
  PERMANENT: 3,
} as const)
export type RetryDisposition = (typeof RetryDisposition)[keyof typeof RetryDisposition]

/** Codec pipeline kind admitted by `MediaSlotTable`. */
export const MediaCodecKind = objectFreeze({
  VIDEO_DECODER: 1,
  VIDEO_ENCODER: 2,
  AUDIO_DECODER: 3,
  AUDIO_ENCODER: 4,
} as const)
export type MediaCodecKind = (typeof MediaCodecKind)[keyof typeof MediaCodecKind]

/** Supported WebCodecs `VideoPixelFormat` identifiers. */
export const MediaVideoPixelFormat = objectFreeze({
  I420: 1,
  I420A: 2,
  I422: 3,
  I444: 4,
  NV12: 5,
  RGBA: 6,
  RGBX: 7,
  BGRA: 8,
  BGRX: 9,
} as const)
export type MediaVideoPixelFormat =
  (typeof MediaVideoPixelFormat)[keyof typeof MediaVideoPixelFormat]

/** Supported WebCodecs `AudioSampleFormat` identifiers. */
export const MediaAudioSampleFormat = objectFreeze({
  U8: 1,
  S16: 2,
  S32: 3,
  F32: 4,
  U8_PLANAR: 5,
  S16_PLANAR: 6,
  S32_PLANAR: 7,
  F32_PLANAR: 8,
} as const)
export type MediaAudioSampleFormat =
  (typeof MediaAudioSampleFormat)[keyof typeof MediaAudioSampleFormat]

/** Encoded chunk frame type (`key` vs `delta`). */
export const MediaChunkType = objectFreeze({
  KEY: "key",
  DELTA: "delta",
} as const)
export type MediaChunkType = (typeof MediaChunkType)[keyof typeof MediaChunkType]

/** Flags accepted by `READ_FRAME`. */
export const MediaReadFlag = objectFreeze({
  NONE: 0,
  AUTO_RELEASE: 1,
} as const)
export type MediaReadFlag = (typeof MediaReadFlag)[keyof typeof MediaReadFlag]

/** Atomic slot states inside `MediaArena`. */
export const MediaArenaSlotState = objectFreeze({
  FREE: 0,
  WRITING: 1,
  READY: 2,
  READING: 3,
  CONSUMED: 4,
} as const)
export type MediaArenaSlotState = (typeof MediaArenaSlotState)[keyof typeof MediaArenaSlotState]

/** Directional role of a fixed-length `MediaArena` slab. */
export const MediaArenaRole = objectFreeze({
  UPLOAD: 1,
  DOWNLOAD: 2,
} as const)
export type MediaArenaRole = (typeof MediaArenaRole)[keyof typeof MediaArenaRole]

/** Negative WASI errnos returned across the media ABI and completions. */
export const MEDIA_ERRNO = objectFreeze({
  again: -EAGAIN,
  badf: -EBADF,
  busy: -EBUSY,
  canceled: -ECANCELED,
  fbig: -EFBIG,
  intr: -EINTR,
  invalid: -EINVAL,
  io: -EIO,
  mfile: -EMFILE,
  nobufs: -ENOBUFS,
  nodev: -ENODEV,
  nomem: -ENOMEM,
  nospc: -ENOSPC,
  notsup: -ENOTSUP,
  pipe: -EPIPE,
} as const)

/** Message types posted between a guest thread and the page media owner. */
export const MediaMessageType = objectFreeze({
  OPEN: "open",
  CLOSE: "close",
  CANCEL_OPEN: "cancel-open",
} as const)
export type MediaMessageType = (typeof MediaMessageType)[keyof typeof MediaMessageType]

/** Message types posted between the page media owner and the dedicated media service Worker. */
export const MediaServiceMessageType = objectFreeze({
  BOOTSTRAP: "bootstrap",
  OPEN: "open",
  CLOSE: "close",
  CANCEL_OPEN: "cancel-open",
  REVOKE: "revoke",
  DISPOSE: "dispose",
  OPENED: "opened",
  CLOSED: "closed",
  RETIRED: "retired",
  RETIREMENT_FAILED: "retirement-failed",
  DISPOSED: "disposed",
} as const)
export type MediaServiceMessageType =
  (typeof MediaServiceMessageType)[keyof typeof MediaServiceMessageType]

/** Wire envelope layout constants (honoring `browser/gpu/transport.ts` alignment). */
export const MEDIA_WIRE = objectFreeze({
  commandHeaderBytes: GPU_COMMAND_HEADER_BYTES,
  completionHeaderBytes: GPU_COMPLETION_HEADER_BYTES,
  recordAlign: GPU_RECORD_ALIGN,
  lengthOffset: GPU_RECORD_LENGTH_OFFSET,
  commandEnvelopeBytes: 24,
  commandRequestIdOffset: 8,
  commandMetaLengthOffset: 12,
  commandBinaryLengthOffset: 16,
  commandReservedOffset: 20,
  replyEnvelopeBytes: 32,
  replyRequestIdOffset: 8,
  replyStatusOffset: 12,
  replyMetaLengthOffset: 16,
  replyReleasedSlotOffset: 20,
  replyReleasedGenOffset: 24,
  replyReservedOffset: 28,
} as const)

/** Byte geometry of a `MediaArena` fixed SAB header and slot directory. */
export const MEDIA_ARENA_LAYOUT = objectFreeze({
  headerBytes: 64,
  slots: 64,
  slotBytes: 32,
  directoryOffset: 64,
  dataOffset: 64 + 64 * 32,
  terminalCell: 0,
  guestLockCell: 1,
  roleCell: 2,
  slotCountCell: 3,
  dataOffsetCell: 4,
  dataBytesCell: 5,
  stateOffset: 0,
  offsetOffset: 8,
  lengthOffset: 12,
  ownerTagOffset: 16,
  handleBytes: 16,
  handleSlotOffset: 0,
  handleGenOffset: 4,
  handleOffsetOffset: 8,
  handleLengthOffset: 12,
  rangeAlign: 64,
} as const)

/** Single connection id assigned to a media process's pre-shared connection. */
export const SHARED_MEDIA_CONNECTION_ID = 1

/** Pre-attached fixed SAB backing for one granted media process image. */
export interface SharedMediaBacking {
  readonly id: number
  readonly control: SharedArrayBuffer
  readonly readerControl: SharedArrayBuffer
  readonly commands: SharedArrayBuffer
  readonly replies: SharedArrayBuffer
  readonly uploadArena: SharedArrayBuffer
  readonly downloadArena: SharedArrayBuffer
}

/** A pending media claim identifies the opening port. Settled OpenClaim values are nonnegative. */
export const FIRST_MEDIA_CLAIM = -1
export const LAST_MEDIA_CLAIM = -0x80000000

/** Cloneable launch authority passed into a guest Worker. */
export interface MediaConnection {
  readonly claimToken: number
  readonly port: MessagePort
  readonly revocation: SharedArrayBuffer
  readonly shared: SharedMediaBacking
}

/** Handle describing one allocated or published range inside a `MediaArena`. */
export interface MediaArenaHandle {
  readonly slotId: number
  readonly generation: number
  readonly offset: number
  readonly length: number
}

/** Open message sent from a guest thread to the page owner. */
export interface MediaOpen {
  readonly type: typeof MediaMessageType.OPEN
  readonly id: number
}

/** Lifecycle handle returned by `runtime.media().grant()`. */
export interface MediaGrant {
  readonly id: number
  dispose(): void
  retired(): Promise<void>
}
