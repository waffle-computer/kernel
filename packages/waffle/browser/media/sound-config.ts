import { MediaCodecKind } from "./protocol.js"

interface SoundFormat {
  readonly sampleRate: number
  readonly numberOfChannels: number
}

const FLAC_MARKER = 0x664c6143 // "fLaC"
/** Header of the STREAMINFO block: type 0 and 34 bytes, without the bit for the last block. */
const FLAC_STREAMINFO_HEADER = 34
const FLAC_BLOCK_HEADER_MASK = 0x7fffffff
const FLAC_DESCRIPTION_BYTES = 42
const FLAC_MIN_BLOCK_SAMPLES = 16
const VORBIS_HEADER_BYTES = 30
const VORBIS_HEADERS_BEFORE_LAST = 2
const VORBIS_LACING_FULL = 255
const VORBIS_ID_START = 0x01766f72 // 1, "vor"
const VORBIS_ID_END = 0x72626973 // "rbis"
const VORBIS_MAX_CHANNELS = 32
/** 96 kHz is the highest rate of AAC. A packet lasts at most 128 ms, so it gives less than 2 MiB. */
const AAC_MAX_SAMPLES_PER_SECOND = 96_000 * 32

/** Rate and channels from STREAMINFO, which has to be the first block of the description. */
function flacFormat(view: DataView): SoundFormat | undefined {
  if (view.byteLength < FLAC_DESCRIPTION_BYTES || view.getUint32(0) !== FLAC_MARKER)
    return undefined
  if ((view.getUint32(4) & FLAC_BLOCK_HEADER_MASK) !== FLAC_STREAMINFO_HEADER) return undefined
  if (view.getUint16(10) < FLAC_MIN_BLOCK_SAMPLES) return undefined
  // 20 bits of rate, 3 bits of channels minus one, then the sample size.
  const packed = view.getUint32(18)
  return { sampleRate: packed >>> 12, numberOfChannels: ((packed >>> 9) & 7) + 1 }
}

/** Rate and channels from the identification header, the first of the three in the description. */
function vorbisFormat(view: DataView): SoundFormat | undefined {
  if (view.byteLength < 2 || view.getUint8(0) !== VORBIS_HEADERS_BEFORE_LAST) return undefined
  if (view.getUint8(1) !== VORBIS_HEADER_BYTES) return undefined
  // The length of the comment header comes next, as a run of 255 and a last smaller byte.
  let start = 2
  while (start < view.byteLength && view.getUint8(start) === VORBIS_LACING_FULL) start++
  start++
  if (view.byteLength < start + VORBIS_HEADER_BYTES) return undefined
  if (view.getUint32(start) !== VORBIS_ID_START || view.getUint32(start + 3) !== VORBIS_ID_END)
    return undefined
  const numberOfChannels = view.getUint8(start + 11)
  if (numberOfChannels > VORBIS_MAX_CHANNELS) return undefined
  return { sampleRate: view.getUint32(start + 12, true), numberOfChannels }
}

/**
 * Gives a sound decoder the rate and channels that its stream really has, or `undefined` for a
 * configuration that no stream can have. WebKit on Apple systems takes the input format from the
 * description and converts to the configured one, so a wrong configuration makes one small chunk as
 * large as the program likes. `MEDIA_LIMITS.maxNativeAudioBytes` counts on this. Opus and MP3 need
 * nothing: their packets are at most 120 ms long, which stays small at every rate WebKit takes.
 */
export function soundDecoderConfig(
  kind: MediaCodecKind,
  config: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (kind !== MediaCodecKind.AUDIO_DECODER || typeof config.codec !== "string") return config
  if (config.codec.startsWith("mp4a")) {
    const samples = Number(config.sampleRate) * Number(config.numberOfChannels)
    return samples > AAC_MAX_SAMPLES_PER_SECOND ? undefined : config
  }
  if (config.codec !== "flac" && config.codec !== "vorbis") return config
  const { description } = config
  if (!(description instanceof Uint8Array)) return undefined
  const view = new DataView(description.buffer, description.byteOffset, description.byteLength)
  const format = config.codec === "flac" ? flacFormat(view) : vorbisFormat(view)
  if (!format || format.sampleRate === 0 || format.numberOfChannels === 0) return undefined
  return { ...config, ...format }
}
