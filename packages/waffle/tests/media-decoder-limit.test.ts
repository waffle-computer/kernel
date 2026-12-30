import { expect, test } from "bun:test"
import {
  MEDIA_ERRNO,
  MEDIA_LIMITS,
  MediaCodecKind,
  MediaCommandOpcode,
  MediaReplyOpcode,
} from "../browser/media/protocol.js"
import type { DecodedMediaReply } from "../browser/media/wire.js"
import { GuestMediaDriver, flushMicrotasks, openConnectedPair } from "./helpers/media-harness.js"

const VIDEO_CONFIG = { codec: "avc1.42001F", codedWidth: 16, codedHeight: 16 }
const AUDIO_CONFIG = { codec: "opus", sampleRate: 48_000, numberOfChannels: 2 }

/** A program on a bounded device whose decoder gives output only when the test says so. */
async function openDecoder(kind: MediaCodecKind) {
  const pair = await openConnectedPair({ bounded: true })
  const { codecs, driver, host, connId } = pair
  codecs.autoDecodeMode = "manual"
  const isVideo = kind === MediaCodecKind.VIDEO_DECODER
  let codecId = 0
  const send = async (
    opcode: MediaCommandOpcode,
    meta: Record<string, unknown> = {},
    binary?: Uint8Array,
  ): Promise<{ readonly status: number; readonly replies: DecodedMediaReply[] }> => {
    const { requestId } = driver.sendCommand(connId, opcode, { codecId, ...meta }, binary)
    host.service()!.pumpOnce()
    await flushMicrotasks(4)
    const { replies } = driver.drainReplies(connId)
    return { status: replies.find((r) => r.requestId === requestId)?.status ?? 1, replies }
  }
  const opened = await send(MediaCommandOpcode.CODEC_OPEN, {
    kind,
    config: isVideo ? VIDEO_CONFIG : AUDIO_CONFIG,
  })
  codecId = Number(opened.replies[0]!.meta.codecId)
  const native = isVideo ? codecs.decoders[0]! : codecs.audioDecoders[0]!
  const outputOpcode = isVideo
    ? MediaReplyOpcode.OUTPUT_VIDEO_FRAME
    : MediaReplyOpcode.OUTPUT_AUDIO_DATA
  return {
    ...pair,
    native,
    send,
    submit: async (chunkType: "key" | "delta", timestamp: number) =>
      (
        await send(
          MediaCommandOpcode.SUBMIT_CHUNK,
          { chunkType, timestamp },
          new Uint8Array([1, 2, 3]),
        )
      ).status,
    release: async (outputId: number) =>
      (await send(MediaCommandOpcode.RELEASE_FRAME, { outputId })).status,
    /** The decoder finishes `count` inputs and gives one output for each. */
    emit: (count: number) => {
      for (let i = 0; i < count; i++) {
        native.emitOutput(isVideo ? codecs.makeFrame({ timestamp: i }) : codecs.makeAudioData())
      }
    },
    outputs: (replies: readonly DecodedMediaReply[]) =>
      replies.filter((r) => r.opcode === outputOpcode).map((r) => Number(r.meta.outputId)),
    drain: async () => {
      await flushMicrotasks(2)
      return driver.drainReplies(connId).replies
    },
  }
}

function hasError(replies: readonly DecodedMediaReply[]): boolean {
  return replies.some((r) => r.opcode === MediaReplyOpcode.CODEC_ERROR)
}

for (const [name, kind] of [
  ["video", MediaCodecKind.VIDEO_DECODER],
  ["sound", MediaCodecKind.AUDIO_DECODER],
] as const) {
  test(`a ${name} decoder delivers every output of the input it accepted while one was held`, async () => {
    const decoder = await openDecoder(kind)
    try {
      expect(await decoder.submit("key", 0)).toBe(0)
      decoder.native.queueSize = 0
      decoder.emit(1)
      const [held] = decoder.outputs(await decoder.drain())

      for (let i = 1; i <= MEDIA_LIMITS.maxHeldOutputsBounded; i++) {
        expect(await decoder.submit("delta", i)).toBe(0)
      }
      decoder.native.queueSize = 0
      decoder.emit(MEDIA_LIMITS.maxHeldOutputsBounded)
      const replies = await decoder.drain()
      expect(hasError(replies)).toBe(false)
      const later = decoder.outputs(replies)
      expect(later.length).toBe(MEDIA_LIMITS.maxHeldOutputsBounded)

      // Five are held now. Input waits until fewer than the limit are left.
      expect(await decoder.submit("delta", 9)).toBe(MEDIA_ERRNO.again)
      expect(await decoder.release(held!)).toBe(0)
      expect(await decoder.submit("delta", 9)).toBe(MEDIA_ERRNO.again)
      expect(await decoder.release(later[0]!)).toBe(0)
      expect(await decoder.submit("delta", 9)).toBe(0)
    } finally {
      await decoder.owner.dispose()
    }
    expect(decoder.codecs.closedFrames).toBe(decoder.codecs.allocatedFrames)
    expect(decoder.codecs.closedAudioData).toBe(decoder.codecs.allocatedAudioData)
  })
}

test("a flush delivers everything a reordering decoder kept back, then finishes", async () => {
  const decoder = await openDecoder(MediaCodecKind.VIDEO_DECODER)
  const inputs = MEDIA_LIMITS.maxHeldOutputsBounded * 3
  try {
    for (let i = 0; i < inputs; i++) {
      expect(await decoder.submit(i === 0 ? "key" : "delta", i)).toBe(0)
      decoder.native.queueSize = 0
    }
    decoder.codecs.deferFlush = true
    const flushed = await decoder.send(MediaCommandOpcode.FLUSH)
    expect(flushed.replies).toEqual([])
    decoder.emit(inputs)
    decoder.native.pendingFlush!.resolve()
    const replies = await decoder.drain()
    expect(hasError(replies)).toBe(false)
    expect(decoder.outputs(replies).length).toBe(inputs)
    expect(replies.at(-1)?.opcode).toBe(MediaReplyOpcode.FLUSH_DONE)
    expect(replies.at(-1)?.status).toBe(0)

    for (const outputId of decoder.outputs(replies)) {
      expect(await decoder.release(outputId)).toBe(0)
    }
    expect(await decoder.submit("key", 100)).toBe(0)
  } finally {
    await decoder.owner.dispose()
  }
  expect(decoder.codecs.closedFrames).toBe(decoder.codecs.allocatedFrames)
})

test("a program that keeps a frame until the next one comes is never refused input for it", async () => {
  const decoder = await openDecoder(MediaCodecKind.VIDEO_DECODER)
  try {
    expect(await decoder.submit("key", 0)).toBe(0)
    decoder.native.queueSize = 0
    decoder.emit(1)
    const held = decoder.outputs(await decoder.drain())
    expect(held.length).toBe(1)

    // The next frame depends on many later ones, so the decoder takes input and gives nothing.
    for (let i = 1; i <= MEDIA_LIMITS.maxHeldOutputsBounded * 3; i++) {
      expect(await decoder.submit("delta", i)).toBe(0)
      decoder.native.queueSize = 0
    }
  } finally {
    await decoder.owner.dispose()
  }
})

test("a reset after outputs past the limit leaves a decoder that works", async () => {
  const decoder = await openDecoder(MediaCodecKind.VIDEO_DECODER)
  try {
    expect(await decoder.submit("key", 0)).toBe(0)
    decoder.native.queueSize = 0
    decoder.emit(MEDIA_LIMITS.maxHeldOutputsBounded + 2)
    expect(hasError(await decoder.drain())).toBe(false)
    expect((await decoder.send(MediaCommandOpcode.RESET)).status).toBe(0)
    expect(decoder.codecs.closedFrames).toBe(MEDIA_LIMITS.maxHeldOutputsBounded + 2)
    expect(
      (await decoder.send(MediaCommandOpcode.CODEC_CONFIGURE, { config: VIDEO_CONFIG })).status,
    ).toBe(0)
    expect(await decoder.submit("key", 1)).toBe(0)
  } finally {
    await decoder.owner.dispose()
  }
})

test("a signal while a large command is half written doesn't end the connection", async () => {
  const { driver, host, owner, grant, connId } = await openConnectedPair({ commandBytes: 4096 })
  try {
    // The first word counts the bytes the program has written.
    const published = new Int32Array(grant.connection.shared.commands, 0, 1)
    const before = Atomics.load(published, 0)
    const signalled = new GuestMediaDriver(
      grant.connection,
      {
        interruptPending: () => Atomics.load(published, 0) !== before,
        signalDispatcher: () => {},
      },
      // Every turn of the waiting append lets the service read what is in the ring.
      () => host.service()?.pumpOnce(),
    )
    const sent = signalled.sendCommand(
      connId,
      MediaCommandOpcode.SUBMIT_CHUNK,
      { codecId: 1, chunkType: "key", timestamp: 0 },
      new Uint8Array(32_768),
    )
    expect(sent.status).toBe(0)
    // The last part went out after the service's last turn.
    host.service()?.pumpOnce()
    const { replies } = driver.drainReplies(connId)
    expect(replies.map((reply) => reply.status)).toEqual([MEDIA_ERRNO.badf])
  } finally {
    await owner.dispose()
  }
})
