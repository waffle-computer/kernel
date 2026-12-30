import { MediaAudioSampleFormat, MediaCodecKind, MediaVideoPixelFormat } from "./protocol.js"
import { soundDecoderConfig } from "./sound-config.js"

/** All WebCodecs `VideoPixelFormat` strings accepted by `browser/media`. */
export const SUPPORTED_VIDEO_PIXEL_FORMATS = [
  "I420",
  "I420A",
  "I422",
  "I444",
  "NV12",
  "RGBA",
  "RGBX",
  "BGRA",
  "BGRX",
] as const
export type SupportedVideoPixelFormat = (typeof SUPPORTED_VIDEO_PIXEL_FORMATS)[number]

/** All WebCodecs `AudioSampleFormat` strings accepted by `browser/media`. */
export const SUPPORTED_AUDIO_SAMPLE_FORMATS = [
  "u8",
  "s16",
  "s32",
  "f32",
  "u8-planar",
  "s16-planar",
  "s32-planar",
  "f32-planar",
] as const
export type SupportedAudioSampleFormat = (typeof SUPPORTED_AUDIO_SAMPLE_FORMATS)[number]

export const VIDEO_FORMAT_TO_CODE: Readonly<
  Record<SupportedVideoPixelFormat, MediaVideoPixelFormat>
> = Object.freeze({
  I420: MediaVideoPixelFormat.I420,
  I420A: MediaVideoPixelFormat.I420A,
  I422: MediaVideoPixelFormat.I422,
  I444: MediaVideoPixelFormat.I444,
  NV12: MediaVideoPixelFormat.NV12,
  RGBA: MediaVideoPixelFormat.RGBA,
  RGBX: MediaVideoPixelFormat.RGBX,
  BGRA: MediaVideoPixelFormat.BGRA,
  BGRX: MediaVideoPixelFormat.BGRX,
})

export const AUDIO_FORMAT_TO_CODE: Readonly<
  Record<SupportedAudioSampleFormat, MediaAudioSampleFormat>
> = Object.freeze({
  u8: MediaAudioSampleFormat.U8,
  s16: MediaAudioSampleFormat.S16,
  s32: MediaAudioSampleFormat.S32,
  f32: MediaAudioSampleFormat.F32,
  "u8-planar": MediaAudioSampleFormat.U8_PLANAR,
  "s16-planar": MediaAudioSampleFormat.S16_PLANAR,
  "s32-planar": MediaAudioSampleFormat.S32_PLANAR,
  "f32-planar": MediaAudioSampleFormat.F32_PLANAR,
})

const MAX_SAFE_DIM = 16384
const MAX_CHECKED_BYTES = 0x7fffffff
const MAX_AUDIO_CHANNELS = 32

interface H264LevelEntry {
  readonly level: number
  readonly maxMacroblocks: number
  readonly maxBitrate: number
}

const H264_LEVELS: readonly H264LevelEntry[] = [
  { level: 0x1e, maxMacroblocks: 1620, maxBitrate: 10_000_000 },
  { level: 0x1f, maxMacroblocks: 3600, maxBitrate: 14_000_000 },
  { level: 0x20, maxMacroblocks: 5120, maxBitrate: 20_000_000 },
  { level: 0x28, maxMacroblocks: 8192, maxBitrate: 20_000_000 },
  { level: 0x2a, maxMacroblocks: 8704, maxBitrate: 50_000_000 },
  { level: 0x32, maxMacroblocks: 22080, maxBitrate: 135_000_000 },
  { level: 0x33, maxMacroblocks: 36864, maxBitrate: 240_000_000 },
  { level: 0x34, maxMacroblocks: 36864, maxBitrate: 480_000_000 },
]

const AVC1_PATTERN = /^avc1\.([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/
const WEBKIT_NORMALIZABLE_PROFILES = new Set(["42", "4D", "64"])

export interface MediaPlaneLayout {
  readonly offset: number
  readonly stride: number
}

export interface MediaRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

interface CheckedLayoutResult {
  readonly ok: true
  readonly planes: readonly MediaPlaneLayout[]
  readonly totalBytes: number
}

export interface CheckedLayoutError {
  readonly ok: false
  readonly reason: string
}

export type CheckedLayout = CheckedLayoutResult | CheckedLayoutError

export interface VideoFrameLike {
  readonly format: string | null
  readonly codedWidth: number
  readonly codedHeight: number
  readonly visibleRect?: MediaRect | null
  readonly timestamp: number
  readonly duration?: number | null
  readonly colorSpace?: Record<string, unknown> | null
  allocationSize(options?: { readonly rect?: MediaRect }): number
  copyTo(
    destination: Uint8Array,
    options?: { readonly rect?: MediaRect },
  ): Promise<readonly MediaPlaneLayout[]>
  close(): void
}

export interface AudioDataLike {
  readonly format: string | null
  readonly sampleRate: number
  readonly numberOfFrames: number
  readonly numberOfChannels: number
  readonly timestamp: number
  readonly duration: number
  allocationSize(options: { readonly planeIndex: number; readonly format?: string }): number
  copyTo(
    destination: Uint8Array,
    options: { readonly planeIndex: number; readonly format?: string },
  ): void
  close(): void
}

export interface EncodedChunkLike {
  readonly type: "key" | "delta"
  readonly timestamp: number
  readonly duration?: number | null
  readonly byteLength: number
  copyTo(destination: Uint8Array): void
}

export interface EncodedChunkMetadataLike {
  readonly decoderConfig?: {
    readonly codec?: string
    readonly description?: BufferSource
    readonly codedWidth?: number
    readonly codedHeight?: number
    readonly sampleRate?: number
    readonly numberOfChannels?: number
  }
}

export interface NativeCodecLike {
  readonly state: string
  readonly decodeQueueSize?: number
  readonly encodeQueueSize?: number
  ondequeue?: (() => void) | null
  configure(config: Record<string, unknown>): void
  decode?(chunk: unknown): void
  encode?(frame: unknown, options?: Record<string, unknown>): void
  flush(): Promise<void>
  reset(): void
  close(): void
}

export interface CodecConstructorLike<TConfig = Record<string, unknown>> {
  new (init: {
    output: (output: unknown, metadata?: EncodedChunkMetadataLike) => void
    error: (error: unknown) => void
  }): NativeCodecLike
  isConfigSupported(
    config: TConfig,
  ): Promise<{ readonly supported?: boolean; readonly config?: TConfig }>
}

export interface MediaCodecEnvironment {
  readonly VideoDecoder?: CodecConstructorLike
  readonly VideoEncoder?: CodecConstructorLike
  readonly AudioDecoder?: CodecConstructorLike
  readonly AudioEncoder?: CodecConstructorLike
  readonly VideoFrame?: new (data: Uint8Array, init: Record<string, unknown>) => VideoFrameLike
  readonly AudioData?: new (init: Record<string, unknown>) => AudioDataLike
  readonly EncodedVideoChunk?: new (init: Record<string, unknown>) => EncodedChunkLike
  readonly EncodedAudioChunk?: new (init: Record<string, unknown>) => EncodedChunkLike
  readonly isWebKit?: boolean
}

function isSupportedVideoPixelFormat(value: unknown): value is SupportedVideoPixelFormat {
  return typeof value === "string" && Object.hasOwn(VIDEO_FORMAT_TO_CODE, value)
}

export function isSupportedAudioSampleFormat(value: unknown): value is SupportedAudioSampleFormat {
  return typeof value === "string" && Object.hasOwn(AUDIO_FORMAT_TO_CODE, value)
}

/** Detects Apple WebKit (excluding Chromium and Firefox) for defensive H.264 policy. */
function detectWebKitUserAgent(): boolean {
  const nav = (globalThis as { navigator?: { userAgent?: string } }).navigator
  const ua = nav?.userAgent ?? ""
  if (!ua.includes("AppleWebKit")) return false
  if (ua.includes("Chrome") || ua.includes("Chromium") || ua.includes("Firefox")) return false
  return true
}

/** Default environment resolving standard WebCodecs globals when present. */
export function defaultCodecEnvironment(): MediaCodecEnvironment {
  const host = globalThis as unknown as MediaCodecEnvironment
  return {
    VideoDecoder: host.VideoDecoder,
    VideoEncoder: host.VideoEncoder,
    AudioDecoder: host.AudioDecoder,
    AudioEncoder: host.AudioEncoder,
    VideoFrame: host.VideoFrame,
    AudioData: host.AudioData,
    EncodedVideoChunk: host.EncodedVideoChunk,
    EncodedAudioChunk: host.EncodedAudioChunk,
    isWebKit: detectWebKitUserAgent(),
  }
}

/** Selects the minimum H.264 level byte covering `(codedWidth, codedHeight)` and `bitrate`. */
export function selectH264Level(codedWidth: number, codedHeight: number, bitrate = 0): number {
  const width = Number.isInteger(codedWidth) && codedWidth > 0 ? codedWidth : 16
  const height = Number.isInteger(codedHeight) && codedHeight > 0 ? codedHeight : 16
  const macroblocks = Math.ceil(width / 16) * Math.ceil(height / 16)
  const targetBitrate = Number.isFinite(bitrate) && bitrate > 0 ? bitrate : 0
  for (const entry of H264_LEVELS) {
    if (macroblocks <= entry.maxMacroblocks && targetBitrate <= entry.maxBitrate) return entry.level
  }
  return H264_LEVELS[H264_LEVELS.length - 1]!.level
}

/**
 * Normalizes an `avc1.PPCCLL` codec string:
 * - Raises level `LL` so 720p uses >= Level 3.1 (0x1F) and 1080p uses >= Level 4.0 (0x28).
 * - On WebKit video encode, normalizes compatible profiles to Constrained Baseline `avc1.4240xx`.
 */
export function normalizeH264CodecString(
  codec: string,
  codedWidth: number,
  codedHeight: number,
  bitrate: number | undefined,
  isWebKit: boolean,
  isEncode: boolean,
): string {
  const match = AVC1_PATTERN.exec(codec)
  if (!match) return codec
  const profile = match[1]!.toUpperCase()
  const constraints = match[2]!.toUpperCase()
  const parsedLevel = Number.parseInt(match[3]!, 16)
  const requiredLevel = selectH264Level(codedWidth, codedHeight, bitrate)
  const finalLevel = Math.max(parsedLevel, requiredLevel)
  const levelHex = finalLevel.toString(16).toUpperCase().padStart(2, "0")
  if (isWebKit && isEncode && WEBKIT_NORMALIZABLE_PROFILES.has(profile)) {
    return `avc1.4240${levelHex}`
  }
  return `avc1.${profile}${constraints}${levelHex}`
}

function readNumericDim(primary: unknown, fallback: unknown): number {
  if (typeof primary === "number") return primary
  if (typeof fallback === "number") return fallback
  return 0
}

/** Normalizes codec config before probing or configuring native WebCodecs. */
export function normalizeCodecConfig(
  kind: MediaCodecKind,
  rawConfig: Record<string, unknown>,
  isWebKit: boolean,
): Record<string, unknown> {
  const config: Record<string, unknown> = { ...rawConfig }
  if (typeof config.codec !== "string") return config
  const isVideo = kind === MediaCodecKind.VIDEO_DECODER || kind === MediaCodecKind.VIDEO_ENCODER
  if (!isVideo) return config
  const isEncode = kind === MediaCodecKind.VIDEO_ENCODER
  const width = readNumericDim(config.width, config.codedWidth)
  const height = readNumericDim(config.height, config.codedHeight)
  const bitrate = typeof config.bitrate === "number" ? config.bitrate : undefined
  if (width > 0 && height > 0) {
    config.codec = normalizeH264CodecString(
      config.codec,
      width,
      height,
      bitrate,
      isWebKit,
      isEncode,
    )
  }
  return config
}

export function codecConstructorFor(
  kind: MediaCodecKind,
  env: MediaCodecEnvironment,
): CodecConstructorLike | undefined {
  switch (kind) {
    case MediaCodecKind.VIDEO_DECODER:
      return env.VideoDecoder
    case MediaCodecKind.VIDEO_ENCODER:
      return env.VideoEncoder
    case MediaCodecKind.AUDIO_DECODER:
      return env.AudioDecoder
    case MediaCodecKind.AUDIO_ENCODER:
      return env.AudioEncoder
    default:
      return undefined
  }
}

/** Mandatory `isConfigSupported()` pre-validation returning `{ supported: false }` on absence or error. */
export async function probeCodecConfig(
  kind: MediaCodecKind,
  rawConfig: Record<string, unknown>,
  env: MediaCodecEnvironment,
): Promise<{ readonly supported: boolean; readonly config: Record<string, unknown> }> {
  const checked = soundDecoderConfig(kind, rawConfig)
  if (!checked) return { supported: false, config: rawConfig }
  const normalized = normalizeCodecConfig(kind, checked, env.isWebKit ?? false)
  const ctor = codecConstructorFor(kind, env)
  if (!ctor || typeof ctor.isConfigSupported !== "function")
    return { supported: false, config: normalized }
  try {
    const result = await ctor.isConfigSupported(normalized)
    return {
      supported: Boolean(result?.supported),
      config: result?.config ? { ...normalized, ...result.config } : normalized,
    }
  } catch {
    return { supported: false, config: normalized }
  }
}

interface PlaneDimension {
  readonly rowBytes: number
  readonly rows: number
}

function planeDimensionsFor(
  format: SupportedVideoPixelFormat,
  codedWidth: number,
  codedHeight: number,
): readonly PlaneDimension[] {
  const halfW = Math.ceil(codedWidth / 2)
  const halfH = Math.ceil(codedHeight / 2)
  switch (format) {
    case "I420":
      return [
        { rowBytes: codedWidth, rows: codedHeight },
        { rowBytes: halfW, rows: halfH },
        { rowBytes: halfW, rows: halfH },
      ]
    case "I420A":
      return [
        { rowBytes: codedWidth, rows: codedHeight },
        { rowBytes: halfW, rows: halfH },
        { rowBytes: halfW, rows: halfH },
        { rowBytes: codedWidth, rows: codedHeight },
      ]
    case "I422":
      return [
        { rowBytes: codedWidth, rows: codedHeight },
        { rowBytes: halfW, rows: codedHeight },
        { rowBytes: halfW, rows: codedHeight },
      ]
    case "I444":
      return [
        { rowBytes: codedWidth, rows: codedHeight },
        { rowBytes: codedWidth, rows: codedHeight },
        { rowBytes: codedWidth, rows: codedHeight },
      ]
    case "NV12":
      return [
        { rowBytes: codedWidth, rows: codedHeight },
        { rowBytes: halfW * 2, rows: halfH },
      ]
    case "RGBA":
    case "RGBX":
    case "BGRA":
    case "BGRX":
      return [{ rowBytes: codedWidth * 4, rows: codedHeight }]
  }
}

function checkedMultiply(a: number, b: number): number | undefined {
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 0 || b < 0) return undefined
  if (a > 0 && b > Math.floor(MAX_CHECKED_BYTES / a)) return undefined
  return a * b
}

function checkedAdd(a: number, b: number): number | undefined {
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 0 || b < 0) return undefined
  if (a > MAX_CHECKED_BYTES - b) return undefined
  return a + b
}

/** Parses an optional `{ x, y, width, height }` rectangle from untrusted command metadata. */
export function readOptionalRect(value: unknown): MediaRect | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const obj = value as Record<string, unknown>
  if (
    typeof obj.x !== "number" ||
    typeof obj.y !== "number" ||
    typeof obj.width !== "number" ||
    typeof obj.height !== "number"
  )
    return undefined
  return { x: obj.x, y: obj.y, width: obj.width, height: obj.height }
}

/** Validates an optional visible rectangle inside `(codedWidth, codedHeight)`. */
export function validateVisibleRect(
  rect: MediaRect | undefined,
  codedWidth: number,
  codedHeight: number,
): boolean {
  if (!rect) return true
  if (
    !Number.isInteger(rect.x) ||
    !Number.isInteger(rect.y) ||
    !Number.isInteger(rect.width) ||
    !Number.isInteger(rect.height)
  )
    return false
  if (rect.x < 0 || rect.y < 0 || rect.width <= 0 || rect.height <= 0) return false
  return rect.x + rect.width <= codedWidth && rect.y + rect.height <= codedHeight
}

function validateExplicitPlanes(
  dims: readonly PlaneDimension[],
  layout: readonly MediaPlaneLayout[],
): CheckedLayout {
  if (layout.length !== dims.length)
    return { ok: false, reason: "Plane layout count does not match format" }
  const spans: { start: number; end: number }[] = []
  const validated: MediaPlaneLayout[] = []
  let maxEnd = 0
  for (let index = 0; index < dims.length; index++) {
    const dim = dims[index]!
    const entry = layout[index]!
    if (!Number.isInteger(entry.offset) || !Number.isInteger(entry.stride))
      return { ok: false, reason: "Plane offset and stride must be integers" }
    if (entry.offset < 0 || entry.stride < dim.rowBytes)
      return { ok: false, reason: "Plane offset negative or stride narrower than row" }
    const planeBytes = checkedMultiply(entry.stride, dim.rows)
    if (planeBytes === undefined) return { ok: false, reason: "Plane byte size overflow" }
    const end = checkedAdd(entry.offset, planeBytes)
    if (end === undefined) return { ok: false, reason: "Plane end offset overflow" }
    spans.push({ start: entry.offset, end })
    validated.push({ offset: entry.offset, stride: entry.stride })
    if (end > maxEnd) maxEnd = end
  }
  spans.sort((a, b) => a.start - b.start)
  for (let i = 1; i < spans.length; i++) {
    if (spans[i]!.start < spans[i - 1]!.end) return { ok: false, reason: "Overlapping planes" }
  }
  return { ok: true, planes: validated, totalBytes: maxEnd }
}

/**
 * Validates pixel format, dimensions, optional visibleRect, and explicit or tightly packed
 * `PlaneLayout[]` with overflow-checked integer arithmetic.
 */
export function validateVideoPlaneLayout(
  format: unknown,
  codedWidth: number,
  codedHeight: number,
  layout?: readonly MediaPlaneLayout[],
  visibleRect?: MediaRect,
): CheckedLayout {
  if (!isSupportedVideoPixelFormat(format))
    return { ok: false, reason: "Unsupported video pixel format" }
  if (
    !Number.isInteger(codedWidth) ||
    !Number.isInteger(codedHeight) ||
    codedWidth <= 0 ||
    codedHeight <= 0 ||
    codedWidth > MAX_SAFE_DIM ||
    codedHeight > MAX_SAFE_DIM
  )
    return { ok: false, reason: "Invalid video dimensions" }
  if (!validateVisibleRect(visibleRect, codedWidth, codedHeight))
    return { ok: false, reason: "Visible rect exceeds coded frame" }
  const dims = planeDimensionsFor(format, codedWidth, codedHeight)
  if (layout !== undefined) return validateExplicitPlanes(dims, layout)
  const packed: MediaPlaneLayout[] = []
  let offset = 0
  for (const dim of dims) {
    const planeBytes = checkedMultiply(dim.rowBytes, dim.rows)
    if (planeBytes === undefined) return { ok: false, reason: "Packed plane overflow" }
    const nextOffset = checkedAdd(offset, planeBytes)
    if (nextOffset === undefined) return { ok: false, reason: "Packed layout overflow" }
    packed.push({ offset, stride: dim.rowBytes })
    offset = nextOffset
  }
  return { ok: true, planes: packed, totalBytes: offset }
}

/** Memory that a decoded sound output holds. */
export function decodedAudioBytes(format: SupportedAudioSampleFormat, data: AudioDataLike): number {
  return data.numberOfFrames * data.numberOfChannels * audioBytesPerSample(format)
}

function audioBytesPerSample(format: SupportedAudioSampleFormat): number {
  if (format === "u8" || format === "u8-planar") return 1
  if (format === "s16" || format === "s16-planar") return 2
  return 4
}

function isPlanarAudioFormat(format: SupportedAudioSampleFormat): boolean {
  return format.endsWith("-planar")
}

/** Validates audio format, frame count, and channel count without integer overflow. */
export function validateAudioLayout(
  format: unknown,
  numberOfFrames: number,
  numberOfChannels: number,
):
  | {
      readonly ok: true
      readonly totalBytes: number
      readonly planeBytes: number
      readonly planes: number
    }
  | CheckedLayoutError {
  if (!isSupportedAudioSampleFormat(format))
    return { ok: false, reason: "Unsupported audio sample format" }
  if (!Number.isInteger(numberOfFrames) || numberOfFrames <= 0)
    return { ok: false, reason: "Invalid audio frame count" }
  if (
    !Number.isInteger(numberOfChannels) ||
    numberOfChannels < 1 ||
    numberOfChannels > MAX_AUDIO_CHANNELS
  )
    return { ok: false, reason: "Invalid audio channel count" }
  const bps = audioBytesPerSample(format)
  const samplesTotal = checkedMultiply(numberOfFrames, numberOfChannels)
  if (samplesTotal === undefined) return { ok: false, reason: "Audio sample count overflow" }
  const totalBytes = checkedMultiply(samplesTotal, bps)
  if (totalBytes === undefined) return { ok: false, reason: "Audio byte size overflow" }
  if (isPlanarAudioFormat(format)) {
    const planeBytes = checkedMultiply(numberOfFrames, bps)
    if (planeBytes === undefined) return { ok: false, reason: "Audio plane size overflow" }
    return { ok: true, totalBytes, planeBytes, planes: numberOfChannels }
  }
  return { ok: true, totalBytes, planeBytes: totalBytes, planes: 1 }
}

/** Checks a decoded `VideoFrame`'s pixel format; rejects `null` or unsupported formats. */
export function validateDecodedVideoFrameFormat(
  frame: VideoFrameLike,
): SupportedVideoPixelFormat | undefined {
  if (frame.format === null || !isSupportedVideoPixelFormat(frame.format)) return undefined
  return frame.format
}
