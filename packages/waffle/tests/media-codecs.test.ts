import { describe, expect, test } from "bun:test"
import {
  SUPPORTED_AUDIO_SAMPLE_FORMATS,
  SUPPORTED_VIDEO_PIXEL_FORMATS,
  normalizeCodecConfig,
  normalizeH264CodecString,
  probeCodecConfig,
  selectH264Level,
  validateAudioLayout,
  validateDecodedVideoFrameFormat,
  validateVideoPlaneLayout,
  type VideoFrameLike,
} from "../browser/media/codecs.js"
import { MEDIA_LIMITS, MediaCodecKind } from "../browser/media/protocol.js"

describe("media codecs validation and normalization", () => {
  test("selects H.264 level >= 3.1 for 720p and >= 4.0 for 1080p", () => {
    expect(selectH264Level(1280, 720)).toBeGreaterThanOrEqual(0x1f)
    expect(selectH264Level(1920, 1080)).toBeGreaterThanOrEqual(0x28)
    expect(selectH264Level(3840, 2160)).toBeGreaterThanOrEqual(0x33)
    expect(selectH264Level(640, 360, 25_000_000)).toBeGreaterThanOrEqual(0x2a)

    expect(normalizeH264CodecString("avc1.42001E", 1280, 720, undefined, false, true)).toBe(
      "avc1.42001F",
    )
    expect(normalizeH264CodecString("avc1.64001F", 1920, 1080, undefined, false, true)).toBe(
      "avc1.640028",
    )
    // Never downgrades an already higher level.
    expect(normalizeH264CodecString("avc1.640033", 1280, 720, undefined, false, true)).toBe(
      "avc1.640033",
    )
  })

  test("applies defensive WebKit Constrained Baseline avc1.4240xx policy on H.264 video encode", () => {
    const webkit720 = normalizeCodecConfig(
      MediaCodecKind.VIDEO_ENCODER,
      { codec: "avc1.64001E", width: 1280, height: 720, bitrate: 2_000_000 },
      true,
    )
    expect(webkit720.codec).toBe("avc1.42401F")

    const webkit1080 = normalizeCodecConfig(
      MediaCodecKind.VIDEO_ENCODER,
      { codec: "avc1.4D001F", width: 1920, height: 1080 },
      true,
    )
    expect(webkit1080.codec).toBe("avc1.424028")

    // Video decode keeps profile on WebKit while raising level.
    const webkitDecode = normalizeCodecConfig(
      MediaCodecKind.VIDEO_DECODER,
      { codec: "avc1.64001E", codedWidth: 1920, codedHeight: 1080 },
      true,
    )
    expect(webkitDecode.codec).toBe("avc1.640028")
  })

  test("validates all 9 supported VideoPixelFormats and exact byte sizes including padded strides", () => {
    for (const format of SUPPORTED_VIDEO_PIXEL_FORMATS) {
      const packed = validateVideoPlaneLayout(format, 64, 32)
      expect(packed.ok, format).toBe(true)
    }

    // Exact canonical sizes cited in Section 6.2.
    const uhdI420 = validateVideoPlaneLayout("I420", 3840, 2160)
    expect(uhdI420.ok && uhdI420.totalBytes).toBe(12_441_600)
    expect(uhdI420.ok && uhdI420.totalBytes <= MEDIA_LIMITS.maxUsableStagingBytes).toBe(true)

    const hdRgba = validateVideoPlaneLayout("RGBA", 1920, 1080)
    expect(hdRgba.ok && hdRgba.totalBytes).toBe(8_294_400)
    expect(hdRgba.ok && hdRgba.totalBytes <= MEDIA_LIMITS.maxUsableStagingBytes).toBe(true)

    const uhdRgba = validateVideoPlaneLayout("RGBA", 3840, 2160)
    expect(uhdRgba.ok && uhdRgba.totalBytes).toBe(33_177_600)
    expect(uhdRgba.ok && uhdRgba.totalBytes > MEDIA_LIMITS.maxUsableStagingBytes).toBe(true)

    // Padded strides accepted when non-overlapping.
    const padded = validateVideoPlaneLayout("I420", 16, 8, [
      { offset: 0, stride: 32 },
      { offset: 256, stride: 16 },
      { offset: 320, stride: 16 },
    ])
    expect(padded.ok).toBe(true)
    if (padded.ok) expect(padded.totalBytes).toBe(384)

    // Rejects overlapping planes, narrow strides, integer overflow, bad visibleRect, and unknown formats.
    expect(
      validateVideoPlaneLayout("I420", 16, 8, [
        { offset: 0, stride: 16 },
        { offset: 64, stride: 8 },
        { offset: 128, stride: 8 },
      ]).ok,
    ).toBe(false)
    expect(validateVideoPlaneLayout("RGBA", 16, 8, [{ offset: 0, stride: 32 }]).ok).toBe(false)
    expect(validateVideoPlaneLayout("RGBA", 16, 8, [{ offset: 0x7ffffff0, stride: 64 }]).ok).toBe(
      false,
    )
    expect(
      validateVideoPlaneLayout("RGBA", 16, 8, undefined, { x: 8, y: 0, width: 10, height: 8 }).ok,
    ).toBe(false)
    expect(validateVideoPlaneLayout("UNKNOWN", 16, 8).ok).toBe(false)
    expect(validateVideoPlaneLayout(null, 16, 8).ok).toBe(false)
  })

  test("validates all 8 AudioSampleFormats and rejects overflows", () => {
    for (const format of SUPPORTED_AUDIO_SAMPLE_FORMATS) {
      const res = validateAudioLayout(format, 960, 2)
      expect(res.ok, format).toBe(true)
    }
    const f32Planar = validateAudioLayout("f32-planar", 960, 2)
    expect(f32Planar.ok && f32Planar.totalBytes).toBe(7680)
    expect(f32Planar.ok && f32Planar.planes).toBe(2)

    expect(validateAudioLayout("f32", 0x3fffffff, 4).ok).toBe(false)
    expect(validateAudioLayout("f32", 128, 33).ok).toBe(false)
    expect(validateAudioLayout("f64", 128, 2).ok).toBe(false)
  })

  test("probeCodecConfig handles absent constructors, unsupported configs, and throwing probes", async () => {
    const absent = await probeCodecConfig(
      MediaCodecKind.VIDEO_DECODER,
      { codec: "avc1.42001F" },
      {},
    )
    expect(absent.supported).toBe(false)

    const throwing = await probeCodecConfig(
      MediaCodecKind.VIDEO_DECODER,
      { codec: "avc1.42001F" },
      {
        VideoDecoder: class {
          state = "unconfigured"
          configure() {}
          flush() {
            return Promise.resolve()
          }
          reset() {}
          close() {}
          static async isConfigSupported(): Promise<{ supported: boolean }> {
            throw new TypeError("unsupported")
          }
        },
      },
    )
    expect(throwing.supported).toBe(false)
  })

  test("validateDecodedVideoFrameFormat rejects null and unsupported pixel formats", () => {
    const makeFrame = (format: string | null): VideoFrameLike => ({
      format,
      codedWidth: 16,
      codedHeight: 16,
      timestamp: 0,
      allocationSize: () => 0,
      copyTo: async () => [],
      close() {},
    })
    expect(validateDecodedVideoFrameFormat(makeFrame("I420"))).toBe("I420")
    expect(validateDecodedVideoFrameFormat(makeFrame("BGRX"))).toBe("BGRX")
    expect(validateDecodedVideoFrameFormat(makeFrame(null))).toBeUndefined()
    expect(validateDecodedVideoFrameFormat(makeFrame("P010"))).toBeUndefined()
  })
})
