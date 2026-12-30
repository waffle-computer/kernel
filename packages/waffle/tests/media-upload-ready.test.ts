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
const CONFIG = { codec: "avc1.42001F", width: 64, height: 64 }
/** Questions to the browser about a configuration that a page, and one program, can have open. */
const PAGE_PROBES = 32
const PROGRAM_PROBES = 16
/** The codec ID of a notice that is not about one codec. */
const NO_CODEC = 0

type Host = ReturnType<typeof createInProcessMediaHost>
type Owner = ReturnType<typeof createMediaOwner>

/** A program with a video encoder. */
async function openProgram(host: Host, owner: Owner) {
  const grant = owner.media.grant()
  const { shared, port } = grant.connection
  port.postMessage({ type: "open", id: shared.id })
  await flushMicrotasks()
  Atomics.store(new Int32Array(shared.control, 0, 16), OpenControl.claim, OpenClaim.open)
  const driver = new GuestMediaDriver(grant.connection)
  /** Replies that no call took. */
  const later: DecodedMediaReply[] = []
  const take = (matches: (reply: DecodedMediaReply) => boolean): DecodedMediaReply | undefined => {
    later.push(...driver.drainReplies(shared.id).replies)
    const at = later.findIndex(matches)
    return at < 0 ? undefined : later.splice(at, 1)[0]
  }
  const isNotice = (reply: DecodedMediaReply) => reply.opcode === MediaReplyOpcode.CODEC_READY
  let codecId = 0
  /** Sends a command and returns its answer. */
  const call = async (
    opcode: MediaCommandOpcode,
    meta: Record<string, unknown>,
  ): Promise<DecodedMediaReply> => {
    const { requestId } = driver.sendCommand(shared.id, opcode, { codecId, ...meta })
    host.service()!.pumpOnce()
    await flushMicrotasks(2)
    const answer = take((reply) => reply.requestId === requestId)
    if (!answer) throw new Error(`Command ${opcode} got no answer`)
    return answer
  }
  const opened = await call(MediaCommandOpcode.CODEC_OPEN, {
    kind: MediaCodecKind.VIDEO_ENCODER,
    config: CONFIG,
  })
  codecId = Number(opened.meta.codecId)
  return {
    grant,
    call,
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
    /** Asks whether a configuration works, without waiting for the browser's answer. */
    probe: (count: number) => {
      for (let i = 0; i < count; i++) {
        driver.sendCommand(shared.id, MediaCommandOpcode.PROBE, {
          kind: MediaCodecKind.VIDEO_ENCODER,
          config: CONFIG,
        })
      }
    },
    abort: async (uploadId: number) =>
      (await call(MediaCommandOpcode.ABORT_FRAME_UPLOAD, { uploadId })).status,
    /** What a program does that only waits in `completions`: it sends nothing. */
    waitUntilReady: async (ready = codecId) => {
      const deadline = performance.now() + HANG_CAP_MS
      for (;;) {
        const notice = take(isNotice)
        if (notice) return notice.meta.codecId === ready
        if (performance.now() > deadline) throw new Error("Nothing woke the program")
        await Bun.sleep(1)
      }
    },
    /** `CODEC_READY` replies that come within a few turns of the service. */
    notices: async () => {
      for (let turn = 0; turn < 3; turn++) {
        host.service()!.pumpOnce()
        await flushMicrotasks(1)
      }
      later.push(...driver.drainReplies(shared.id).replies)
      return later.filter(isNotice).length
    },
  }
}

/** Programs of one page. They share the memory for frames they send in parts. */
async function openPrograms(count: number) {
  const codecs = createFakeCodecController()
  const credit = new PartitionedMediaCredit()
  const host = createInProcessMediaHost({ env: codecs.env, credit })
  const owner = createMediaOwner(() => {}, { workerFactory: host.workerFactory })
  const programs = []
  for (let i = 0; i < count; i++) programs.push(await openProgram(host, owner))
  return { codecs, owner, programs }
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

/** Two programs use all probes of the page, and the third is refused each command that needs one. */
async function refuseProbes() {
  const page = await openPrograms(3)
  const [first, second, waiting] = page.programs
  page.codecs.deferProbe = true
  first!.probe(PROGRAM_PROBES)
  second!.probe(PROGRAM_PROBES)
  await waiting!.call(MediaCommandOpcode.RESET, {})
  expect(page.codecs.pendingProbes.length).toBe(PAGE_PROBES)
  return { ...page, first: first!, waiting: waiting! }
}

for (const [name, opcode] of [
  ["PROBE", MediaCommandOpcode.PROBE],
  ["CODEC_OPEN", MediaCommandOpcode.CODEC_OPEN],
  ["CODEC_CONFIGURE", MediaCommandOpcode.CODEC_CONFIGURE],
] as const) {
  test(`a program whose ${name} was refused is told when another program's probe ends`, async () => {
    const { codecs, owner, waiting } = await refuseProbes()
    const send = async () =>
      (await waiting.call(opcode, { kind: MediaCodecKind.VIDEO_ENCODER, config: CONFIG })).status
    try {
      expect(await send()).toBe(MEDIA_ERRNO.again)
      expect(await waiting.notices()).toBe(0)
      codecs.deferProbe = false
      codecs.pendingProbes[0]!.resolve({ supported: true })
      expect(await waiting.waitUntilReady(NO_CODEC)).toBe(true)
      expect(await send()).toBe(0)
      expect(await waiting.notices()).toBe(0)
    } finally {
      await owner.dispose()
    }
  })
}

test("a program whose PROBE was refused is told when a program with open probes ends", async () => {
  const { owner, first, waiting } = await refuseProbes()
  try {
    const refused = await waiting.call(MediaCommandOpcode.PROBE, {
      kind: MediaCodecKind.VIDEO_ENCODER,
      config: CONFIG,
    })
    expect(refused.status).toBe(MEDIA_ERRNO.again)
    first.grant.dispose()
    expect(await waiting.waitUntilReady(NO_CODEC)).toBe(true)
  } finally {
    await owner.dispose()
  }
})
