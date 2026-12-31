import { expect, test } from "bun:test"
import {
  MEDIA_ERRNO,
  MediaCodecKind,
  MediaCommandOpcode,
  MediaReplyOpcode,
} from "../browser/media/protocol.js"
import type { DecodedMediaReply } from "../browser/media/wire.js"
import { flushMicrotasks, openConnectedPair } from "./helpers/media-harness.js"

/** Fixed numbers, so that a changed limit makes these tests fail instead of changing them. */
const OPEN_FRAMES = 48
const HELD_FRAMES = 8
const HANG_CAP_MS = 5000

const VIDEO_CONFIG = { codec: "avc1.42001F", codedWidth: 128, codedHeight: 128 }

/** A program with the smallest reply ring and two video decoders, which give output when the test says so. */
async function openTwoDecoders() {
  const pair = await openConnectedPair({ bounded: false, replyBytes: 4096 })
  const { codecs, driver, host, connId } = pair
  codecs.autoDecodeMode = "manual"
  const pump = async () => {
    host.service()!.pumpOnce()
    await flushMicrotasks(4)
  }
  const ids: number[] = []
  for (let i = 0; i < 2; i++) {
    driver.sendCommand(connId, MediaCommandOpcode.CODEC_OPEN, {
      kind: MediaCodecKind.VIDEO_DECODER,
      config: VIDEO_CONFIG,
    })
    await pump()
    ids.push(Number(driver.drainReplies(connId).replies[0]!.meta.codecId))
  }
  return {
    ...pair,
    ids,
    pump,
    /** Sends a chunk without looking at any reply. */
    submit: (codecId: number, timestamp: number) =>
      driver.sendCommand(
        connId,
        MediaCommandOpcode.SUBMIT_CHUNK,
        { codecId, chunkType: timestamp === 0 ? "key" : "delta", timestamp },
        new Uint8Array([1, 2, 3]),
      ),
    emit: (decoder: number, count: number) => {
      for (let i = 0; i < count; i++) {
        codecs.decoders[decoder]!.emitOutput(
          codecs.makeFrame({
            timestamp: 100_000 + i,
            width: 128,
            height: 128,
          }),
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
        await pump()
      }
    },
  }
}

const framesOf = (replies: readonly DecodedMediaReply[], codecId: number) =>
  replies
    .filter((r) => r.opcode === MediaReplyOpcode.OUTPUT_VIDEO_FRAME && r.meta.codecId === codecId)
    .map((r) => Number(r.meta.outputId))

test("a burst from two decoders that doesn't fit in the reply ring arrives once there is room", async () => {
  const program = await openTwoDecoders()
  const inputs = 8
  try {
    for (const codecId of program.ids) {
      for (let i = 0; i < inputs; i++) program.submit(codecId, i)
    }
    await program.pump()
    // The program doesn't run while both decoders finish.
    program.emit(0, inputs)
    program.emit(1, inputs)

    const replies = await program.drainAll()
    const expected = Array.from({ length: inputs }, (_, i) => i + 1)
    for (const codecId of program.ids) expect(framesOf(replies, codecId)).toEqual(expected)
    expect(
      replies.filter((r) => r.opcode === MediaReplyOpcode.SUBMIT_ACK && r.status === 0).length,
    ).toBe(2 * inputs)
  } finally {
    await program.owner.dispose()
  }
  expect(program.codecs.closedFrames).toBe(program.codecs.allocatedFrames)
})

test("one input can give as many outputs as a decoder may hold, and one more ends only that decoder", async () => {
  const program = await openTwoDecoders()
  const [first, second] = program.ids as [number, number]
  const { codecs } = program
  try {
    program.submit(first, 0)
    program.submit(second, 0)
    await program.pump()
    program.emit(1, 1)
    program.emit(0, OPEN_FRAMES)
    const replies = await program.drainAll()
    expect(framesOf(replies, first).length).toBe(OPEN_FRAMES)
    expect(replies.some((r) => r.opcode === MediaReplyOpcode.CODEC_ERROR)).toBe(false)
    expect(codecs.closedFrames).toBe(0)

    program.emit(0, 1)
    const after = await program.drainAll()
    expect(after.map((r) => [r.opcode, r.status, r.meta.codecId])).toEqual([
      [MediaReplyOpcode.CODEC_ERROR, MEDIA_ERRNO.nospc, first],
    ])
    expect(codecs.decoders[0]!.closed).toBe(true)
    // All frames of the first decoder are closed, and the frame of the second is still open.
    expect(codecs.closedFrames).toBe(OPEN_FRAMES + 1)

    program.submit(second, 1)
    await program.pump()
    program.emit(1, 1)
    expect(framesOf(await program.drainAll(), second)).toEqual([2])
  } finally {
    await program.owner.dispose()
  }
  expect(codecs.closedFrames).toBe(codecs.allocatedFrames)
})

test("a program that ends while replies wait for room leaves no frame open", async () => {
  const program = await openTwoDecoders()
  const { codecs, grant } = program
  try {
    for (const codecId of program.ids) program.submit(codecId, 0)
    await program.pump()
    program.emit(0, OPEN_FRAMES)
    program.emit(1, OPEN_FRAMES)
    expect(codecs.closedFrames).toBe(0)
    grant.dispose()
    await grant.retired()
    expect(codecs.closedFrames).toBe(2 * OPEN_FRAMES)
    expect(codecs.closedCodecs).toBe(2)
    expect(program.host.service()!.slotTable.totalCodecs).toBe(0)
  } finally {
    await program.owner.dispose()
  }
})

test("commands wait while a program reads no replies, and each one is answered when it does", async () => {
  const program = await openTwoDecoders()
  const [codecId] = program.ids as [number]
  const cells = new Int32Array(program.grant.connection.shared.commands, 0, 3)
  /** Bytes of commands that the service has left in the ring. */
  const unreadCommands = () => (Atomics.load(cells, 0) - Atomics.load(cells, 2)) >>> 0
  const sent: number[] = []
  try {
    // Far more than the ring and the service keep. Without the pause the loop would end by itself.
    while (unreadCommands() === 0 && sent.length < 50_000) {
      for (let i = 0; i < 64; i++) {
        sent.push(
          program.driver.sendCommand(program.connId, MediaCommandOpcode.RESET, { codecId })
            .requestId,
        )
      }
      program.host.service()!.pumpOnce()
      program.host.service()!.pumpOnce()
    }
    expect(unreadCommands()).toBeGreaterThan(0)
    const left = unreadCommands()
    await program.pump()
    expect(unreadCommands()).toBe(left)

    const replies = await program.drainAll()
    expect(replies.map((r) => r.requestId)).toEqual(sent)
    expect(unreadCommands()).toBe(0)
  } finally {
    await program.owner.dispose()
  }
})

test("a program that waits after EAGAIN is told when the decoder made room without any output", async () => {
  const program = await openTwoDecoders()
  const [codecId] = program.ids as [number]
  const decoder = program.codecs.decoders[0]!
  const ready = (replies: readonly DecodedMediaReply[]) =>
    replies.filter((r) => r.opcode === MediaReplyOpcode.CODEC_READY).map((r) => r.meta.codecId)
  try {
    for (let i = 0; i <= HELD_FRAMES; i++) program.submit(codecId, i)
    await program.pump()
    const answers = await program.drainAll()
    expect(answers.at(-1)?.status).toBe(MEDIA_ERRNO.again)
    expect(ready(answers)).toEqual([])

    // The decoder takes a chunk and needs more before it gives a frame.
    decoder.queueSize--
    decoder.triggerDequeue()
    await flushMicrotasks(2)
    expect(ready(program.driver.drainReplies(program.connId).replies)).toEqual([codecId])

    // One notice for one refusal.
    decoder.queueSize--
    decoder.triggerDequeue()
    expect(await program.drainAll()).toEqual([])
    program.submit(codecId, HELD_FRAMES)
    await program.pump()
    expect((await program.drainAll()).map((r) => r.status)).toEqual([0])
  } finally {
    await program.owner.dispose()
  }
})

test("a program that waits after EAGAIN is told when it has released enough frames", async () => {
  const program = await openTwoDecoders()
  const [codecId] = program.ids as [number]
  const { driver, connId } = program
  try {
    program.submit(codecId, 0)
    await program.pump()
    program.codecs.decoders[0]!.queueSize = 0
    program.emit(0, HELD_FRAMES)
    const { requestId } = program.submit(codecId, 1)
    await program.pump()
    const answers = await program.drainAll()
    expect(answers.find((r) => r.requestId === requestId)?.status).toBe(MEDIA_ERRNO.again)
    const [frame] = framesOf(answers, codecId)

    // From here the test never runs the service. It has to notice the command by itself.
    driver.sendCommand(connId, MediaCommandOpcode.RELEASE_FRAME, { codecId, outputId: frame })
    const opcodes: number[] = []
    const deadline = performance.now() + HANG_CAP_MS
    while (!opcodes.includes(MediaReplyOpcode.CODEC_READY)) {
      if (performance.now() > deadline) throw new Error("Nothing woke the program")
      await Bun.sleep(1)
      opcodes.push(...driver.drainReplies(connId).replies.map((r) => r.opcode))
    }
    expect(opcodes).toEqual([MediaReplyOpcode.RELEASE_DONE, MediaReplyOpcode.CODEC_READY])
  } finally {
    await program.owner.dispose()
  }
})
