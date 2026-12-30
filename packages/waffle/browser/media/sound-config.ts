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
/**
 * How many samples in all channels an AAC decoder may give for one second of its stream, for each
 * hertz of the stream. A packet has at most 4096 samples per channel, so it gives at most 2 MiB.
 */
const AAC_MAX_GROWTH = 128
const AAC_TYPE_ESCAPE = 31
const AAC_TYPE_USAC = 42
/** Rates by index. The last ones are for USAC only, which has a longer index. */
const AAC_RATES: readonly (number | undefined)[] = [
  96_000,
  88_200,
  64_000,
  48_000,
  44_100,
  32_000,
  24_000,
  22_050,
  16_000,
  12_000,
  11_025,
  8000,
  7350,
  undefined,
  undefined,
  57_600,
  51_200,
  40_000,
  38_400,
  34_150,
  28_800,
  25_600,
  20_000,
  19_200,
  17_075,
  14_400,
  12_800,
  9600,
]
const AAC_CONFIG_BYTES = 9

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
 * The stream's rate from an AudioSpecificConfig. A rate is an index, or 24 bits after an index of
 * ones. For HE-AAC it is the rate before the doubling. USAC has its own rate after the usual one.
 */
function aacRate(description: Uint8Array): number | undefined {
  const text = Array.from(description.subarray(0, AAC_CONFIG_BYTES), (byte) =>
    byte.toString(2).padStart(8, "0"),
  ).join("")
  let at = 0
  const read = (bits: number) => parseInt(text.slice(at, (at += bits)), 2)
  const readRate = (bits: number) => {
    const index = read(bits)
    return index === 2 ** bits - 1 ? read(24) : AAC_RATES[index]
  }
  let type = read(5)
  if (type === AAC_TYPE_ESCAPE) type = 32 + read(6)
  let rate = readRate(4)
  read(4) // channels
  if (type === AAC_TYPE_USAC) rate = readRate(5)
  return at <= text.length ? rate : undefined
}

function aacFits(description: Uint8Array, config: Record<string, unknown>): boolean {
  const samples = Number(config.sampleRate) * Number(config.numberOfChannels)
  return samples <= AAC_MAX_GROWTH * (aacRate(description) ?? 0)
}

/**
 * Gives a sound decoder the rate and channels that its stream really has, or `undefined` for a
 * configuration that no stream can have. WebKit on Apple systems takes the input format from the
 * description and converts to the configured one, so a wrong configuration makes one small chunk as
 * large as the program likes. `MEDIA_LIMITS.maxNativeAudioBytes` counts on this. AAC keeps its
 * configuration, which may have twice the rate and channels of the stream, within a limit. Opus and
 * MP3 need nothing: a packet is at most 120 ms, which stays small at every rate WebKit takes.
 */
export function soundDecoderConfig(
  kind: MediaCodecKind,
  config: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (kind !== MediaCodecKind.AUDIO_DECODER || typeof config.codec !== "string") return config
  const { description } = config
  if (config.codec.startsWith("mp4a")) {
    // Without a description nothing is converted: the configuration is the input format as well.
    if (!(description instanceof Uint8Array)) return config
    // Chromium and Firefox read an empty one as none (ADTS), and WebKit refuses it.
    if (description.byteLength === 0) return { ...config, description: undefined }
    return aacFits(description, config) ? config : undefined
  }
  if (config.codec !== "flac" && config.codec !== "vorbis") return config
  if (!(description instanceof Uint8Array)) return undefined
  const view = new DataView(description.buffer, description.byteOffset, description.byteLength)
  const format = config.codec === "flac" ? flacFormat(view) : vorbisFormat(view)
  if (!format || format.sampleRate === 0 || format.numberOfChannels === 0) return undefined
  return { ...config, ...format }
}
