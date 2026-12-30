import { expect, test } from "bun:test"
import { MediaArena } from "../browser/media/arena.js"
import { PartitionedMediaCredit } from "../browser/media/credit.js"
import {
  MEDIA_ARENA_LAYOUT,
  MEDIA_ERRNO,
  MEDIA_LIMITS,
  MediaArenaRole,
  MediaChunkType,
  MediaCodecKind,
  MediaCommandOpcode,
  MediaReplyOpcode,
  type MediaArenaHandle,
} from "../browser/media/protocol.js"
import {
  handleBeginFrameUpload,
  handleSubmitFrame,
  handleUploadFrameStrip,
  type UploadDispatchContext,
} from "../browser/media/service-uploads.js"
import { MediaCodecState, MediaSlotTable } from "../browser/media/slots.js"
import type { DecodedMediaReply, EncodeMediaReplyInput } from "../browser/media/wire.js"
import {
  createFakeCodecController,
  flushMicrotasks,
  openConnectedPair,
} from "./helpers/media-harness.js"

const FRAME = { format: "I420", codedWidth: 64, codedHeight: 64 }
const FRAME_BYTES = (64 * 64 * 3) / 2

/** An encoder whose upload arena has room for one frame, and what its program finds at each reply. */
function openUploads() {
  const arena = new MediaArena(
    new SharedArrayBuffer(MEDIA_ARENA_LAYOUT.dataOffset + FRAME_BYTES),
    MediaArenaRole.UPLOAD,
    true,
  )
  const { env } = createFakeCodecController()
  const slots = new MediaSlotTable({ bounded: false })
  const slot = slots.allocateSlot("program", MediaCodecKind.VIDEO_ENCODER)!
  slot.instance = new env.VideoEncoder!({ output: () => {}, error: () => {} })
  slot.state = MediaCodecState.CONFIGURED
  const write = () => arena.guestAllocateAndWrite(new Uint8Array(FRAME_BYTES), () => undefined)
  const seen: { opcode: number; status: number; roomAtReply: boolean }[] = []
  const ctx: UploadDispatchContext = {
    connectionKey: "program",
    uploadArena: arena,
    credit: new PartitionedMediaCredit(),
    slots,
    env,
    uploads: new Map(),
    // Another thread can read the reply at this moment, and write to the arena at once.
    emit: (reply: EncodeMediaReplyInput) => {
      const claimed = write()
      if (claimed.ok) arena.serviceConsumeUpload(claimed.handle.slotId, claimed.handle.generation)
      seen.push({ opcode: reply.opcode, status: reply.status, roomAtReply: claimed.ok })
      return true
    },
    reapReleasedRanges: () => {},
    failCodec: () => {},
  }
  const command = (opcode: MediaCommandOpcode, meta: Record<string, unknown>) => ({
    opcode,
    requestId: 1,
    meta: { codecId: slot.id, uploadId: 1, ...FRAME, ...meta },
    binary: new Uint8Array(0),
  })
  const fill = (): MediaArenaHandle => {
    const written = write()
    if (!written.ok) throw new Error("The arena was not empty")
    expect(write()).toEqual({ ok: false, errno: MEDIA_ERRNO.again })
    return written.handle
  }
  return { ctx, seen, command, fill }
}

for (const [name, meta, status] of [
  ["a frame", {}, 0],
  ["a frame with a wrong size", { codedWidth: 128 }, MEDIA_ERRNO.invalid],
] as const) {
  test(`the space of ${name} is free when the reply to SUBMIT_FRAME comes`, () => {
    const { ctx, seen, command, fill } = openUploads()
    handleSubmitFrame(ctx, command(MediaCommandOpcode.SUBMIT_FRAME, { ...fill(), ...meta }))
    expect(seen).toEqual([{ opcode: MediaReplyOpcode.SUBMIT_ACK, status, roomAtReply: true }])
  })
}

for (const [name, dstOffset, final, status] of [
  ["a strip", 0, false, 0],
  ["the last strip", 0, true, 0],
  ["a strip outside the frame", 1, false, MEDIA_ERRNO.invalid],
] as const) {
  test(`the space of ${name} is free when the reply to UPLOAD_FRAME_STRIP comes`, () => {
    const { ctx, seen, command, fill } = openUploads()
    handleBeginFrameUpload(ctx, command(MediaCommandOpcode.BEGIN_FRAME_UPLOAD, {}))
    const strip = { ...fill(), dstOffset, final }
    handleUploadFrameStrip(ctx, command(MediaCommandOpcode.UPLOAD_FRAME_STRIP, strip))
    expect(seen).toEqual([
      { opcode: MediaReplyOpcode.UPLOAD_READY, status: 0, roomAtReply: true },
      { opcode: MediaReplyOpcode.STRIP_ACK, status, roomAtReply: true },
    ])
  })
}

/** A program with video decoders that give frames when the test says so. */
async function openDecoders(count: number) {
  const pair = await openConnectedPair({ bounded: false })
  const { codecs, host, driver, connId } = pair
  codecs.autoDecodeMode = "manual"
  const later: DecodedMediaReply[] = []
  /** Lets the service take a few turns, as it does for a program that sends nothing. */
  const turns = async () => {
    for (let i = 0; i < 3; i++) {
      host.service()!.pumpOnce()
      await flushMicrotasks(1)
      later.push(...driver.drainReplies(connId).replies)
    }
  }
  const take = (matches: (reply: DecodedMediaReply) => boolean) => {
    const at = later.findIndex(matches)
    return at < 0 ? undefined : later.splice(at, 1)[0]
  }
  /** Sends commands that the service finds together, and returns the status of each answer. */
  const send = async (...commands: readonly [MediaCommandOpcode, Record<string, unknown>][]) => {
    const requests = commands.map(
      ([opcode, meta]) => driver.sendCommand(connId, opcode, meta, new Uint8Array(1)).requestId,
    )
    host.service()!.pumpOnce()
    await flushMicrotasks(1)
    later.push(...driver.drainReplies(connId).replies)
    return requests.map((id) => take((reply) => reply.requestId === id))
  }
  const ids: number[] = []
  for (let i = 0; i < count; i++) {
    const [opened] = await send([
      MediaCommandOpcode.CODEC_OPEN,
      {
        kind: MediaCodecKind.VIDEO_DECODER,
        config: { codec: "avc1.42001F", codedWidth: 1920, codedHeight: 1080 },
      },
    ])
    ids.push(Number(opened!.meta.codecId))
  }
  return {
    ...pair,
    ids,
    send,
    turns,
    /** The IDs of the frames that a decoder gives now. */
    give: async (decoder: number, frames: number) => {
      for (let i = 0; i < frames; i++) {
        codecs.decoders[decoder]!.emitOutput(codecs.makeFrame({ width: 1920, height: 1080 }))
      }
      await turns()
      return Array.from({ length: frames }, () =>
        Number(
          take((reply) => reply.opcode === MediaReplyOpcode.OUTPUT_VIDEO_FRAME)!.meta.outputId,
        ),
      )
    },
    /** The codecs that `CODEC_READY` named since the last call. */
    notices: async () => {
      await turns()
      const ready = later.filter((reply) => reply.opcode === MediaReplyOpcode.CODEC_READY)
      for (const reply of ready) later.splice(later.indexOf(reply), 1)
      return ready.map((reply) => Number(reply.meta.codecId))
    },
  }
}

for (const [name, opcode] of [
  ["RESET", MediaCommandOpcode.RESET],
  ["CODEC_CLOSE", MediaCommandOpcode.CODEC_CLOSE],
] as const) {
  test(`a program whose READ_FRAME was refused is told when a copy that ${name} cancelled ends`, async () => {
    const program = await openDecoders(2)
    const [first, second] = program.ids
    try {
      // Two frames of 1080p don't fit in the download arena together.
      const [frameA] = await program.give(0, 1)
      const [frameB] = await program.give(1, 1)
      program.codecs.deferCopyTo = true
      const readA = { codecId: first, outputId: frameA }
      const readB = { codecId: second, outputId: frameB }
      const [cancelled, done] = await program.send(
        [MediaCommandOpcode.READ_FRAME, readA],
        [opcode, { codecId: first }],
      )
      expect(cancelled!.status).toBe(MEDIA_ERRNO.canceled)
      expect(done!.status).toBe(0)

      const [refused] = await program.send([MediaCommandOpcode.READ_FRAME, readB])
      expect(refused!.status).toBe(MEDIA_ERRNO.again)
      expect(await program.notices()).toEqual([])

      program.codecs.pendingCopies[0]!.resolve()
      expect(await program.notices()).toEqual([second!])
      program.codecs.deferCopyTo = false
      const [read] = await program.send([MediaCommandOpcode.READ_FRAME, readB])
      expect(read).toMatchObject({ opcode: MediaReplyOpcode.READ_DONE, status: 0 })
      expect(read!.meta).toMatchObject({ codecId: second, outputId: frameB })
      expect(await program.notices()).toEqual([])
    } finally {
      await program.owner.dispose()
    }
  })
}

test("a chunk that is taken doesn't cancel the notice for one that was refused", async () => {
  const program = await openDecoders(1)
  const [codecId] = program.ids
  try {
    const [oldest] = await program.give(0, MEDIA_LIMITS.maxHeldOutputsUnbounded)
    // Two threads send a chunk each, and a third gives a frame back in between.
    const chunk = { codecId, chunkType: MediaChunkType.KEY, timestamp: 0 }
    const answers = await program.send(
      [MediaCommandOpcode.SUBMIT_CHUNK, chunk],
      [MediaCommandOpcode.RELEASE_FRAME, { codecId, outputId: oldest }],
      [MediaCommandOpcode.SUBMIT_CHUNK, chunk],
    )
    expect(answers.map((answer) => answer!.status)).toEqual([MEDIA_ERRNO.again, 0, 0])
    expect(await program.notices()).toEqual([codecId!])
    expect(await program.notices()).toEqual([])
  } finally {
    await program.owner.dispose()
  }
})
