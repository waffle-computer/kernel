import { expect, test } from "bun:test"
import {
  MEDIA_ERRNO,
  MediaChunkType,
  MediaCodecKind,
  MediaCommandOpcode,
  MediaReadFlag,
  MediaReplyOpcode,
} from "../browser/media/protocol.js"
import type { DecodedMediaReply } from "../browser/media/wire.js"
import { GuestMediaDriver, flushMicrotasks, openConnectedPair } from "./helpers/media-harness.js"

/** WebKit on Apple systems gives mono sound in pieces of this many samples, as 32-bit floats. */
const PIECE = 2048
const MIB = 1024 * 1024

/** A program with two mono PCM decoders, which give output when the test says so. */
async function openSoundDecoders(codec: string) {
  const pair = await openConnectedPair({ bounded: false })
  const { codecs, host, connId } = pair
  codecs.autoDecodeMode = "manual"
  // A command larger than the ring needs a service that reads while the program sends.
  const driver = new GuestMediaDriver(pair.grant.connection, undefined, () =>
    host.service()!.pumpOnce(),
  )
  const call = async (
    opcode: MediaCommandOpcode,
    meta: Record<string, unknown>,
    binary?: Uint8Array,
  ) => {
    const { requestId } = driver.sendCommand(connId, opcode, meta, binary)
    host.service()!.pumpOnce()
    await flushMicrotasks(2)
    const { replies } = driver.drainReplies(connId)
    return { answer: replies.find((r) => r.requestId === requestId)!, replies }
  }
  const ids: number[] = []
  for (let i = 0; i < 2; i++) {
    const { answer } = await call(MediaCommandOpcode.CODEC_OPEN, {
      kind: MediaCodecKind.AUDIO_DECODER,
      config: { codec, sampleRate: 48_000, numberOfChannels: 1 },
    })
    ids.push(Number(answer.meta.codecId))
  }
  return {
    ...pair,
    call,
    ids: ids as [number, number],
    submit: async (codecId: number, bytes: number) =>
      (
        await call(
          MediaCommandOpcode.SUBMIT_CHUNK,
          { codecId, chunkType: MediaChunkType.KEY, timestamp: 0 },
          new Uint8Array(bytes),
        )
      ).answer.status,
    /** The decoder gives sound in outputs of `frames` samples. */
    emit: (decoder: number, outputs: number, frames: number) => {
      for (let i = 0; i < outputs; i++) {
        codecs.audioDecoders[decoder]!.emitOutput(
          codecs.makeAudioData({ frames, channels: 1, fill: i % 251 }),
        )
      }
    },
    /** Reads replies until none is left. */
    drainAll: async () => {
      const all: DecodedMediaReply[] = []
      for (;;) {
        const { status, replies } = driver.drainReplies(connId)
        expect(status).toBe(0)
        if (replies.length === 0) return all
        all.push(...replies)
        host.service()!.pumpOnce()
        await flushMicrotasks(1)
      }
    },
    readAndRelease: async (codecId: number, outputId: number) => {
      const { answer } = await call(MediaCommandOpcode.READ_FRAME, {
        codecId,
        outputId,
        planeIndex: 0,
        flags: MediaReadFlag.AUTO_RELEASE,
      })
      expect(answer.status).toBe(0)
      const { slotId, generation, offset, length } = answer.meta as Record<string, number>
      return driver.arenaRead(connId, {
        slotId: slotId!,
        generation: generation!,
        offset: offset!,
        length: length!,
      }).bytes
    },
  }
}

const isError = (reply: DecodedMediaReply) => reply.opcode === MediaReplyOpcode.CODEC_ERROR
const soundOf = (replies: readonly DecodedMediaReply[]) =>
  replies.filter((reply) => reply.opcode === MediaReplyOpcode.OUTPUT_AUDIO_DATA)

test("one large chunk of sound gives a program that didn't read every sample, and the decoder goes on", async () => {
  const program = await openSoundDecoders("pcm-s16")
  const [codecId] = program.ids
  const samples = 131_072
  try {
    expect(await program.submit(codecId, samples * 2)).toBe(0)
    program.codecs.audioDecoders[0]!.queueSize = 0
    program.emit(0, samples / PIECE, PIECE)

    const replies = await program.drainAll()
    expect(replies.filter(isError)).toEqual([])
    const outputs = soundOf(replies)
    expect(outputs.length).toBe(64)
    expect(await program.submit(codecId, 2)).toBe(MEDIA_ERRNO.again)
    let bytes = 0
    for (const [index, output] of outputs.entries()) {
      const piece = await program.readAndRelease(codecId, Number(output.meta.outputId))
      expect(piece.every((value) => value === index)).toBe(true)
      bytes += piece.byteLength
    }
    expect(bytes).toBe(samples * 4)

    expect(await program.submit(codecId, 2)).toBe(0)
    program.emit(0, 1, 1)
    expect(soundOf(await program.drainAll()).length).toBe(1)
  } finally {
    await program.owner.dispose()
  }
  expect(program.codecs.closedAudioData).toBe(program.codecs.allocatedAudioData)
})

test("a decoder can have all the sound open that input can give before EAGAIN", async () => {
  const program = await openSoundDecoders("pcm-u8")
  const [first, second] = program.ids
  const { codecs } = program
  try {
    // 7 outputs held, 8 chunks waiting and 2 in the decoder, each of 512 KiB in 8-bit samples.
    program.emit(0, 7, (2 * MIB) / 4)
    program.emit(0, 10 * 256, PIECE)
    // The last piece of a chunk can be short.
    program.emit(0, 10, 1)
    const replies = await program.drainAll()
    expect(replies.filter(isError)).toEqual([])
    expect(soundOf(replies).length).toBe(7 + 10 * 256 + 10)
    expect(codecs.closedAudioData).toBe(0)

    // Only a decoder that gives more than its input allows gets here. The other one goes on.
    program.emit(0, 1, (2 * MIB) / 4)
    expect((await program.drainAll()).map((r) => [r.opcode, r.status, r.meta.codecId])).toEqual([
      [MediaReplyOpcode.CODEC_ERROR, MEDIA_ERRNO.nospc, first],
    ])
    expect(codecs.closedAudioData).toBe(codecs.allocatedAudioData)
    expect(await program.submit(second, 2)).toBe(0)
    program.emit(1, 1, 1)
    expect(soundOf(await program.drainAll()).length).toBe(1)
  } finally {
    await program.owner.dispose()
  }
  expect(codecs.closedAudioData).toBe(codecs.allocatedAudioData)
})

test("outputs of one sample don't fill the memory with objects", async () => {
  const program = await openSoundDecoders("opus")
  try {
    program.emit(0, 8721, 1)
    expect((await program.drainAll()).filter(isError)).toEqual([])
    program.emit(0, 1, 1)
    expect((await program.drainAll()).map((r) => r.status)).toEqual([MEDIA_ERRNO.nospc])
  } finally {
    await program.owner.dispose()
  }
  expect(program.codecs.closedAudioData).toBe(program.codecs.allocatedAudioData)
})

const HEX = {
  /** STREAMINFO of a FLAC stream with 16 kHz, 8 channels and blocks of 32768 samples. */
  flac16kHz:
    "664c614380000022" + "8000800000002000002203e80ef0000426801a5d51f6ea135e92b099f29cd97db8e1",
  flac96kHz:
    "664c614380000022" + "8000800000002000002217700ef0000426801a5d51f6ea135e92b099f29cd97db8e1",
  /** The rate is 0, which no sound has. */
  flacNoRate:
    "664c614380000022" + "8000800000002000002200000ef0000426801a5d51f6ea135e92b099f29cd97db8e1",
  /** Identification header of a Vorbis stream with 8 kHz and 8 channels, and the start of the next. */
  vorbis8kHz:
    "021e01" +
    "01766f7262697300000000" +
    "08" +
    "401f0000" +
    "0000000000bc020000000000" +
    "9901" +
    "0305",
} as const
const base64 = (hex: string) => Buffer.from(hex, "hex").toString("base64")

/** Opens a decoder with 8 channels at 96 kHz, whatever its stream has. */
async function openStream(codec: string, description: string | undefined) {
  const program = await openSoundDecoders("pcm-s16")
  const { answer } = await program.call(MediaCommandOpcode.CODEC_OPEN, {
    kind: MediaCodecKind.AUDIO_DECODER,
    config: { codec, sampleRate: 96_000, numberOfChannels: 8, descriptionBase64: description },
  })
  const native = program.codecs.audioDecoders[2]
  return { ...program, answer, native }
}

for (const [name, header, rate] of [
  ["16 kHz", HEX.flac16kHz, 16_000],
  ["96 kHz", HEX.flac96kHz, 96_000],
] as const) {
  test(`a FLAC stream of ${name} configured as 96 kHz gives a program that didn't read every sample`, async () => {
    const { answer, native, codecs, submit, drainAll, owner } = await openStream(
      "flac",
      base64(header),
    )
    const chunks = 8
    try {
      expect(answer.status).toBe(0)
      const codecId = Number(answer.meta.codecId)
      for (let i = 0; i < chunks; i++) expect(await submit(codecId, 32)).toBe(0)
      // WebKit converts from the stream's rate to the configured one, and cuts 8 channels like this.
      const { sampleRate, numberOfChannels } = native!.configuredConfig as Record<string, number>
      expect([sampleRate, numberOfChannels]).toEqual([rate, 8])
      const outputs = ((sampleRate! / rate) * chunks * 32_768) / 16_384
      for (let i = 0; i < outputs; i++) {
        native!.emitOutput(codecs.makeAudioData({ frames: 16_384, channels: numberOfChannels }))
      }
      const replies = await drainAll()
      expect(replies.filter(isError)).toEqual([])
      expect(soundOf(replies).length).toBe(16)
      expect(await submit(codecId, 32)).toBe(MEDIA_ERRNO.again)
    } finally {
      await owner.dispose()
    }
  })
}

test("a Vorbis stream uses the rate and channels of its header", async () => {
  const { answer, native, owner } = await openStream("vorbis", base64(HEX.vorbis8kHz))
  expect(answer.status).toBe(0)
  expect(native!.configuredConfig).toMatchObject({ sampleRate: 8000, numberOfChannels: 8 })
  await owner.dispose()
})

for (const [name, codec, description] of [
  ["FLAC without a description", "flac", undefined],
  ["FLAC with half a header", "flac", base64(HEX.flac16kHz.slice(0, 60))],
  ["FLAC without the marker", "flac", base64(HEX.flac16kHz.slice(16))],
  ["FLAC with a rate of 0", "flac", base64(HEX.flacNoRate)],
  ["Vorbis with half a header", "vorbis", base64(HEX.vorbis8kHz.slice(0, 40))],
] as const) {
  test(`${name} is refused like any configuration that doesn't work`, async () => {
    const { answer, native, owner } = await openStream(codec, description)
    expect(answer.status).toBe(MEDIA_ERRNO.notsup)
    expect(native).toBeUndefined()
    await owner.dispose()
  })
}

/** An AudioSpecificConfig for AAC-LC with a rate of `hertz` written out. */
const aacWithRate = (hertz: number) =>
  BigInt(`0b000101111${hertz.toString(2).padStart(24, "0")}0001000`)
    .toString(16)
    .padStart(10, "0")

for (const [name, description, sampleRate, numberOfChannels, status] of [
  ["AAC of 8 kHz as 96 kHz in 8 channels", "1588", 96_000, 8, 0],
  ["AAC of 8 kHz as 768 kHz in 8 channels", "1588", 768_000, 8, MEDIA_ERRNO.notsup],
  ["AAC of 37.8 kHz as it is", aacWithRate(37_800), 37_800, 1, 0],
  // WebKit on macOS gives 10 seconds for each packet of this.
  ["AAC of 100 Hz as 96 kHz in 8 channels", aacWithRate(100), 96_000, 8, MEDIA_ERRNO.notsup],
  ["HE-AAC v2 of 24 kHz as 48 kHz in stereo", "eb098800", 48_000, 2, 0],
  ["xHE-AAC of 48 kHz as it is", "f946232110c000", 48_000, 1, 0],
  ["xHE-AAC that hides 100 Hz", "f9463f00006400", 96_000, 8, MEDIA_ERRNO.notsup],
  ["AAC with half a header", "15", 48_000, 1, MEDIA_ERRNO.notsup],
  ["AAC without a header", undefined, 48_000, 2, 0],
  ["AAC with an empty header", "", 48_000, 2, 0],
] as const) {
  test(`${name} is ${status === 0 ? "decoded" : "refused"}`, async () => {
    const program = await openSoundDecoders("pcm-s16")
    const { answer } = await program.call(MediaCommandOpcode.CODEC_OPEN, {
      kind: MediaCodecKind.AUDIO_DECODER,
      config: {
        codec: "mp4a.40.2",
        sampleRate,
        numberOfChannels,
        descriptionBase64: description && base64(description),
      },
    })
    expect(answer.status).toBe(status)
    if (status === 0) {
      const config = program.codecs.audioDecoders[2]!.configuredConfig!
      expect(config).toMatchObject({ sampleRate, numberOfChannels })
      // An empty description is one that the browser never sees.
      expect(config.description instanceof Uint8Array).toBe(Boolean(description))
    }
    await program.owner.dispose()
  })
}
