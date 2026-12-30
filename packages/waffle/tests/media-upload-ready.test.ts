import { expect, test } from "bun:test"
import { OpenClaim, OpenControl } from "../browser/display/protocol.js"
import { PartitionedMediaCredit } from "../browser/media/credit.js"
import { createMediaOwner } from "../browser/media/owner.js"
import {
  MEDIA_ERRNO,
  MEDIA_LIMITS,
  MediaCodecKind,
  MediaCommandOpcode,
  MediaReplyOpcode,
} from "../browser/media/protocol.js"
import type { DecodedMediaReply } from "../browser/media/wire.js"
import {
  GuestMediaDriver,
  createFakeCodecController,
  createInProcessMediaHost,
  flushMicrotasks,
} from "./helpers/media-harness.js"

const POOL = MEDIA_LIMITS.maxUsableStagingBytes
const MIB = 1024 * 1024
/** The least that a 64x64 frame in I420 needs. A program may ask for more. */
const SMALL = (64 * 64 * 3) / 2
const HANG_CAP_MS = 5000

/** Programs of one page, each with a video encoder. They share the memory for frames they send in parts. */
async function openPrograms(count: number) {
  const codecs = createFakeCodecController()
  const credit = new PartitionedMediaCredit()
  const host = createInProcessMediaHost({ env: codecs.env, credit })
  const owner = createMediaOwner(() => {}, { workerFactory: host.workerFactory })
  const programs = []
  for (let i = 0; i < count; i++) {
    const grant = owner.media.grant()
    const { shared, port } = grant.connection
    port.postMessage({ type: "open", id: shared.id })
    await flushMicrotasks()
    Atomics.store(new Int32Array(shared.control, 0, 16), OpenControl.claim, OpenClaim.open)
    const driver = new GuestMediaDriver(grant.connection)
    /** Sends a command and returns the status of its answer. Other replies stay in `later`. */
    const later: DecodedMediaReply[] = []
    let codecId = 0
    const call = async (
      opcode: MediaCommandOpcode,
      meta: Record<string, unknown>,
    ): Promise<DecodedMediaReply> => {
      const { requestId } = driver.sendCommand(shared.id, opcode, { codecId, ...meta })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      later.push(...driver.drainReplies(shared.id).replies)
      const at = later.findIndex((reply) => reply.requestId === requestId)
      return later.splice(at, 1)[0]!
    }
    const opened = await call(MediaCommandOpcode.CODEC_OPEN, {
      kind: MediaCodecKind.VIDEO_ENCODER,
      config: { codec: "avc1.42001F", width: 64, height: 64 },
    })
    codecId = Number(opened.meta.codecId)
    programs.push({
      grant,
      begin: async (uploadId: number, totalBytes: number) =>
        (
          await call(MediaCommandOpcode.BEGIN_FRAME_UPLOAD, {
            uploadId,
            totalBytes,
            format: "I420",
            codedWidth: 64,
            codedHeight: 64,
          })
        ).status,
      abort: async (uploadId: number) =>
        (await call(MediaCommandOpcode.ABORT_FRAME_UPLOAD, { uploadId })).status,
      /** What a program does that only waits in `completions`: it sends nothing. */
      waitUntilReady: async () => {
        const deadline = performance.now() + HANG_CAP_MS
        for (;;) {
          later.push(...driver.drainReplies(shared.id).replies)
          const at = later.findIndex((reply) => reply.opcode === MediaReplyOpcode.CODEC_READY)
          if (at >= 0) return later.splice(at, 1)[0]!.meta.codecId === codecId
          if (performance.now() > deadline) throw new Error("Nothing woke the program")
          await Bun.sleep(1)
        }
      },
      /** `CODEC_READY` replies that came within a few turns of the service. */
      notices: async () => {
        await Bun.sleep(60)
        later.push(...driver.drainReplies(shared.id).replies)
        return later.filter((reply) => reply.opcode === MediaReplyOpcode.CODEC_READY).length
      },
    })
  }
  return { owner, programs }
}

test("a program whose upload was refused is told when its own uploads made room", async () => {
  const { owner, programs } = await openPrograms(1)
  const [program] = programs
  try {
    expect(await program!.begin(1, POOL)).toBe(0)
    expect(await program!.begin(2, SMALL)).toBe(MEDIA_ERRNO.again)
    expect(await program!.notices()).toBe(0)
    expect(await program!.abort(1)).toBe(0)
    expect(await program!.waitUntilReady()).toBe(true)
    expect(await program!.begin(2, SMALL)).toBe(0)
    expect(await program!.notices()).toBe(0)
  } finally {
    await owner.dispose()
  }
})

test("a program whose upload was refused is told when another program makes room", async () => {
  const { owner, programs } = await openPrograms(2)
  const [holder, waiting] = programs
  try {
    expect(await holder!.begin(1, 10 * MIB)).toBe(0)
    expect(await holder!.begin(2, POOL - 10 * MIB)).toBe(0)
    expect(await waiting!.begin(1, 12 * MIB)).toBe(MEDIA_ERRNO.again)

    // Not enough yet, and a notice now would only make the program ask in vain.
    expect(await holder!.abort(1)).toBe(0)
    expect(await waiting!.notices()).toBe(0)
    expect(await holder!.abort(2)).toBe(0)
    expect(await waiting!.waitUntilReady()).toBe(true)
    expect(await waiting!.begin(1, 12 * MIB)).toBe(0)
  } finally {
    await owner.dispose()
  }
})

test("a program whose upload was refused is told when the program that holds the memory ends", async () => {
  const { owner, programs } = await openPrograms(2)
  const [holder, waiting] = programs
  try {
    expect(await holder!.begin(1, POOL)).toBe(0)
    expect(await waiting!.begin(1, SMALL)).toBe(MEDIA_ERRNO.again)
    holder!.grant.dispose()
    expect(await waiting!.waitUntilReady()).toBe(true)
    expect(await waiting!.begin(1, SMALL)).toBe(0)
  } finally {
    await owner.dispose()
  }
})

test("of two refused uploads the smaller one decides when the program is told", async () => {
  const { owner, programs } = await openPrograms(2)
  const [holder, waiting] = programs
  try {
    expect(await holder!.begin(1, 10 * MIB)).toBe(0)
    expect(await holder!.begin(2, POOL - 10 * MIB)).toBe(0)
    expect(await waiting!.begin(1, 8 * MIB)).toBe(MEDIA_ERRNO.again)
    expect(await waiting!.begin(2, 12 * MIB)).toBe(MEDIA_ERRNO.again)
    expect(await holder!.abort(1)).toBe(0)
    expect(await waiting!.waitUntilReady()).toBe(true)
    expect(await waiting!.begin(1, 8 * MIB)).toBe(0)
  } finally {
    await owner.dispose()
  }
})
