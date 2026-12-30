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

/** WebKit gives decoded sound in pieces of at most this many samples, as 32-bit floats. */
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
  const program = await openSoundDecoders("flac")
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
