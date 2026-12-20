import { expect, test } from "bun:test"
import { getEventListeners } from "node:events"
import { EACCES, EIO, ENOENT, ESRCH } from "../core/control/errno.js"
import { OpenAccess } from "../core/open-access.js"
import { releaseDirectoryStampUnit } from "../proc/directory.js"
import { KernelLaneLost, type KernelLaneStep } from "../proc/owner/kernel-lane.js"
import { KickFlag } from "../proc/intrinsics.js"
import { serveSpawn, type OwnerLaunchPayload } from "../proc/owner/spawn.js"
import { ROOT_CALLER } from "../vfs/types.js"
import { Errno } from "../vfs/errno.js"
import { StageActionKind } from "../vfs/kernel/stage-action-kind.js"
import {
  AuthorityOpcode,
  ERRNO_NONE,
  ERRNO_OWNER_LOST,
  FRAME_LEN_NONE,
  IdentityCounter,
  LANE_CONTROL_BYTES,
  LANE_PAYLOAD_BYTES,
  LaneState,
  nativeLaneWordWait,
  ReplyFlagBit,
  WORD_ARG0_LO,
  WORD_ARG1_LO,
  WORD_ERRNO,
  WORD_FRAME_LEN,
  WORD_OPCODE,
  WORD_REPLY_FLAGS,
  WORD_REPLY_KICK_ARMED,
  WORD_RES_LO,
  WORD_STATE,
  WORD_WAIT_SEQ,
} from "../vfs/transport/lane-layout.js"
import { makeS2a2OwnerEnv, readAdmission } from "./fixtures/s2a2-harness.js"
import { createKernelEnv } from "./helpers/authority-kernel-env.js"

const { STAGE_CONTEXT, STAGED_READY, COLLECT_STAGED, RETIRE_CONTEXT } = AuthorityOpcode
const { STAGE_PENDING, CACHEABLE } = ReplyFlagBit
const NO_FLAGS = 0
const PARENT = ROOT_CALLER.contextKey
const FD = 4
const EMPTY_RESULT_BYTES = 5
const NEGATIVE = -1
const OVERSIZED = LANE_PAYLOAD_BYTES + 1
const direct: number[] = [STAGE_CONTEXT]
const pending = direct.concat(STAGED_READY)
const collected = pending.concat(STAGED_READY, COLLECT_STAGED)

interface Scenario {
  empty?: boolean
  suspend?: boolean
  missing?: boolean
  cancel?: boolean
  target?: number
  rewrite?: (ctrl: Int32Array) => void
  cleanupError?: boolean
}

const flags = (value: number) => (ctrl: Int32Array) => Atomics.store(ctrl, WORD_REPLY_FLAGS, value)
const length = (value: number) => (ctrl: Int32Array) => Atomics.store(ctrl, WORD_FRAME_LEN, value)
const wrongKey = (ctrl: Int32Array) => Atomics.store(ctrl, WORD_RES_LO, PARENT)

async function awaitReply(ctrl: Int32Array) {
  const wait = nativeLaneWordWait(null)
  while (true) {
    const seq = Atomics.load(ctrl, WORD_WAIT_SEQ)
    if (Atomics.load(ctrl, WORD_STATE) === LaneState.DONE) return
    await wait(ctrl, WORD_WAIT_SEQ, seq).value
  }
}

async function holdOpen(signal: AbortSignal, resume: PromiseWithResolvers<void>) {
  const release = () => resume.resolve()
  signal.addEventListener("abort", release, { once: true })
  await resume.promise
  signal.removeEventListener("abort", release)
}

function request({ missing, empty }: Scenario) {
  const path = missing ? "/absent" : "/"
  return {
    executable: "child",
    argv: ["child"],
    env: {},
    cwd: "/",
    job: 0,
    fds: [],
    bindings: [],
    resources: [],
    launchData: false,
    stageActions: empty
      ? [{ kind: StageActionKind.CLOSEFROM, lowFd: FD }]
      : [
          {
            kind: StageActionKind.OPEN,
            path,
            targetFd: FD,
            options: { access: OpenAccess.READ },
            cloexec: false,
            nonBlock: false,
          },
        ],
  }
}

async function exercise(scenario: Scenario) {
  const { image, root } = makeS2a2OwnerEnv({ contextKey: PARENT })
  const child = Atomics.load(new Int32Array(image.root.vfsAllocator), IdentityCounter.NEXT_CONTEXT)
  const resume = Promise.withResolvers<void>()
  const env = await createKernelEnv({
    async openWithContent(attempt, suspend) {
      if (scenario.suspend) await holdOpen(suspend()!, resume)
      return attempt()
    },
  })
  const calls: number[] = []
  const retirements: number[][] = []
  const reports: unknown[] = []
  const launches: OwnerLaunchPayload[] = []
  const frames: { opcode: number; flags: number; bytes: number; errno: number }[] = []
  let rewritten = 0
  let rescuedWaiters = 0
  let waiterListeners = 0
  let scan: ReturnType<typeof setImmediate> | undefined
  let cleanupFailures = 0
  let parked = false
  const { processTable } = env
  env.attachGuest(image.caller)
  const { kernel, sab } = await env.attachAuthority(observe)
  const ctrl = new Int32Array(sab)

  async function observe(step: KernelLaneStep) {
    const opcode = Atomics.load(ctrl, WORD_OPCODE)
    if (step === "publishing") {
      calls.push(opcode)
      if (opcode === RETIRE_CONTEXT)
        retirements.push([Atomics.load(ctrl, WORD_ARG0_LO), Atomics.load(ctrl, WORD_ARG1_LO)])
      return
    }
    if (step !== "waiting") return
    // One realm. The dispatcher publishes DONE before the blocked owner sees the reply.
    await awaitReply(ctrl)
    const bytes = Atomics.load(ctrl, WORD_FRAME_LEN)
    frames.push({
      opcode,
      flags: Atomics.load(ctrl, WORD_REPLY_FLAGS),
      bytes,
      errno: Atomics.load(ctrl, WORD_ERRNO),
    })
    if (opcode === scenario.target && !rewritten) {
      scenario.rewrite!(ctrl)
      rewritten++
    }
    if (opcode === RETIRE_CONTEXT && scenario.cleanupError && !cleanupFailures) {
      Atomics.store(ctrl, WORD_ERRNO, Errno.EACCES)
      cleanupFailures++
    }
    if (opcode === STAGED_READY && bytes === FRAME_LEN_NONE) scan = setImmediate(onEmptyScan)
  }

  // The action cannot finish until we release it. Observe an actual park after the
  // owner's microtasks drain. Rescue a stranded negative control without a timeout.
  function onEmptyScan() {
    if (!kernel.hasPendingStages) return
    parked = Atomics.load(ctrl, WORD_REPLY_KICK_ARMED) === KickFlag.ARMED
    const cancel = image.spawnCancel!
    waiterListeners = getEventListeners(cancel.signal, "abort").length
    if (scenario.target === STAGE_CONTEXT || scenario.target === STAGED_READY) {
      rescuedWaiters = Atomics.notify(ctrl, WORD_WAIT_SEQ)
      cancel.abort()
      return
    }
    if (scenario.cancel) cancel.abort()
    else resume.resolve()
  }

  try {
    const result = await serveSpawn(
      image,
      request(scenario),
      {
        kernel,
        launch: (payload) => launches.push(payload),
        report: (error) => reports.push(error),
      },
      { id: 1 },
    )
    const signal = image.spawnCancel?.signal
    const launch = launches[0]
    const observation = {
      result,
      calls: calls.slice(),
      retirements: retirements.slice(),
      registered: Boolean(signal),
      parked,
      waiterListeners,
      rescuedWaiters,
      launches: launches.length,
      active: readAdmission(root.directory).active,
      alive: Boolean(processTable.getProcess(child)),
    }
    // Snapshot before the fixture can remove a listener, retire a child or release a stamp.
    expect(kernel.hasPendingStages).toBe(false)
    expect(Atomics.load(ctrl, WORD_REPLY_KICK_ARMED)).toBe(KickFlag.DISARMED)
    expect(Atomics.notify(ctrl, WORD_WAIT_SEQ)).toBe(0)
    if (signal) expect(getEventListeners(signal, "abort")).toHaveLength(0)
    expect(processTable.requireProcess(image.contextKey).alive).toBe(true)
    expect(rewritten).toBe(scenario.target === undefined ? 0 : 1)
    expect(cleanupFailures).toBe(scenario.cleanupError ? 1 : 0)
    return { observation, frames: frames.slice(), child, launch, reports }
  } finally {
    if (scan) clearImmediate(scan)
    resume.resolve()
    image.spawnCancel?.abort()
    try {
      if (processTable.getProcess(child)) await kernel.retireStagedContext(child)
      for (const launch of launches) releaseDirectoryStampUnit(launch.stamp)
      expect(processTable.getProcess(child)).toBeUndefined()
      expect(readAdmission(root.directory).active).toBe(0n)
    } finally {
      await env.dispose()
    }
  }
}

for (const suspend of [false, true]) {
  const label = suspend ? "collected" : "direct"
  const path = suspend ? collected : direct
  test(`${label} spawn publishes the opened directory with no remaining waiter`, async () => {
    const { observation, frames, child, launch, reports } = await exercise({ suspend })
    if (launch?.kind !== "spawn") throw new Error("Expected a spawn")
    expect(launch.contextKey).toBe(child)
    expect(launch.transport.bindings.map((entry) => entry.fd)).toEqual([FD])
    expect(launch.transport.resources).toMatchObject([{ kernelFd: FD, resource: "directory" }])
    expect(launch.transport.pid).toBeGreaterThan(0)
    expect(observation).toEqual({
      result: launch.transport.pid,
      calls: path,
      retirements: [],
      registered: suspend,
      parked: suspend,
      waiterListeners: suspend ? 1 : 0,
      rescuedWaiters: 0,
      launches: 1,
      active: 1n,
      alive: true,
    })
    if (suspend)
      expect(frames[0]).toEqual({
        opcode: STAGE_CONTEXT,
        flags: STAGE_PENDING,
        bytes: FRAME_LEN_NONE,
        errno: ERRNO_NONE,
      })
    const success = frames[path.length - 1]!
    expect(success.flags).toBe(NO_FLAGS)
    expect(success.bytes).toBeGreaterThan(EMPTY_RESULT_BYTES)
    expect(success.errno).toBe(ERRNO_NONE)
    expect(reports).toEqual([])
  })
}

test("empty descriptor lists still have an encoded result", async () => {
  const { observation, frames, launch } = await exercise({ empty: true })
  expect(frames).toEqual([
    { opcode: STAGE_CONTEXT, flags: NO_FLAGS, bytes: EMPTY_RESULT_BYTES, errno: ERRNO_NONE },
  ])
  expect(observation.result).toBeGreaterThan(0)
  expect(observation.registered).toBe(false)
  expect(launch?.kind).toBe("spawn")
})

async function refused(scenario: Scenario, calls: number[], errno = EIO, retire = true) {
  const parked = calls.includes(STAGED_READY) && scenario.target !== STAGED_READY
  const { observation, child, reports } = await exercise(scenario)
  expect(observation).toEqual({
    result: -errno,
    calls: retire ? calls.concat(RETIRE_CONTEXT) : calls,
    retirements: retire ? [[0, child]] : [],
    registered: calls.includes(STAGED_READY),
    parked,
    waiterListeners: parked ? 1 : 0,
    rescuedWaiters: 0,
    launches: 0,
    active: 0n,
    alive: false,
  })
  if (scenario.cleanupError)
    expect(reports).toEqual([
      expect.objectContaining({ message: "RETIRE_CONTEXT failed", errno: EACCES }),
    ])
  if (!scenario.cleanupError) expect(reports).toEqual([])
}

test("a cancelled ordinary open retires its child and drops its only waiter", () =>
  refused({ suspend: true, cancel: true }, pending, ESRCH))

test("a collected open error survives a separate retirement error", () =>
  refused({ suspend: true, missing: true, cleanupError: true }, collected, ENOENT))

test("a direct echo error survives a separate retirement error", () =>
  refused({ target: STAGE_CONTEXT, rewrite: wrongKey, cleanupError: true }, direct))

function staleErrorFields(ctrl: Int32Array) {
  flags(STAGE_PENDING)(ctrl)
  length(OVERSIZED)(ctrl)
  wrongKey(ctrl)
}

function snapshotInstead(ctrl: Int32Array) {
  // A complete empty snapshot would decode if the reply selected its own format.
  const payload = new Uint8Array(ctrl.buffer, LANE_CONTROL_BYTES)
  const emptySnapshot = [0, 0, 0]
  payload.set(emptySnapshot)
  length(emptySnapshot.length)(ctrl)
  flags(ReplyFlagBit.FORK_SNAPSHOT)(ctrl)
}

function invalidCwd(ctrl: Int32Array) {
  // Two zero counts and an invalid cwd marker.
  const payload = new Uint8Array(ctrl.buffer, LANE_CONTROL_BYTES)
  payload.set([0, 0, 0, 0, 2])
  length(EMPTY_RESULT_BYTES)(ctrl)
}

for (const suspend of [false, true]) {
  const label = suspend ? "collected" : "direct"
  const path = suspend ? collected : direct
  const target = suspend ? COLLECT_STAGED : STAGE_CONTEXT
  test(`${label} open error retains ENOENT`, () =>
    refused({ suspend, missing: true }, path, ENOENT, suspend))
  test(`${label} open error takes precedence over stale success fields`, () =>
    refused({ suspend, missing: true, target, rewrite: staleErrorFields }, path, ENOENT, suspend))
  for (const [name, rewrite] of [
    ["pending bit with success payload", flags(STAGE_PENDING)],
    ["unrelated flag", flags(CACHEABLE)],
    ["unsolicited snapshot", snapshotInstead],
    ["wrong echo", wrongKey],
    ["no payload", length(FRAME_LEN_NONE)],
    ["negative length", length(NEGATIVE)],
    ["oversized length", length(OVERSIZED)],
    ["truncated counts", length(1)],
    ["invalid cwd marker", invalidCwd],
    ["trailing byte", (ctrl: Int32Array) => Atomics.add(ctrl, WORD_FRAME_LEN, 1)],
  ] as const) {
    test(`${label} rejects ${name} and retires only the requested child`, () =>
      refused({ suspend, target, rewrite }, path))
  }
}

test("collection cannot return a second zero-byte pending acknowledgement", () =>
  refused(
    {
      suspend: true,
      target: COLLECT_STAGED,
      rewrite(ctrl) {
        flags(STAGE_PENDING)(ctrl)
        length(FRAME_LEN_NONE)(ctrl)
      },
    },
    collected,
  ))

test("ready scan preserves its own errno and retires the outstanding key", () =>
  refused(
    {
      suspend: true,
      target: STAGED_READY,
      rewrite(ctrl) {
        Atomics.store(ctrl, WORD_ERRNO, Errno.EACCES)
        staleErrorFields(ctrl)
      },
    },
    pending,
    EACCES,
  ))

for (const [name, rewrite] of [
  ["cleared flag", flags(NO_FLAGS)],
  ["unrelated flag alone", flags(CACHEABLE)],
  ["extra flag", flags(STAGE_PENDING | CACHEABLE)],
  ["snapshot and pending", flags(STAGE_PENDING | ReplyFlagBit.FORK_SNAPSHOT)],
  ["payload", length(1)],
  ["negative length", length(NEGATIVE)],
  ["oversized length", length(OVERSIZED)],
  ["wrong echo", wrongKey],
] as const) {
  test(`pending acknowledgement rejects ${name} before registration`, () =>
    refused({ suspend: true, target: STAGE_CONTEXT, rewrite }, direct))
}

for (const [name, rewrite] of [
  ["pending bit", flags(STAGE_PENDING)],
  ["truncated key", length(1)],
  ["negative length", length(NEGATIVE)],
  ["oversized length", length(OVERSIZED)],
] as const) {
  test(`ready scan rejects ${name} without parking`, () =>
    refused({ suspend: true, target: STAGED_READY, rewrite }, pending))
}

async function directOnly(
  forkSnapshot: boolean,
  rewrite: (ctrl: Int32Array) => void,
  expected: object,
) {
  const env = await createKernelEnv()
  const child = PARENT + 1
  const calls: number[] = []
  try {
    env.attachGuest(ROOT_CALLER)
    const { kernel, sab } = await env.attachAuthority(async (step) => {
      const opcode = Atomics.load(ctrl, WORD_OPCODE)
      if (step === "publishing") calls.push(opcode)
      if (step !== "waiting" || opcode !== STAGE_CONTEXT) return
      await awaitReply(ctrl)
      rewrite(ctrl)
    })
    const ctrl = new Int32Array(sab)
    const stage = kernel.stageContext({
      parentContextKey: PARENT,
      childContextKey: child,
      task: { taskPid: child },
      dropCloexec: !forkSnapshot,
      forkSnapshot,
    })
    const error = await stage.catch((reason: unknown) => reason)
    expect(error).toMatchObject(expected)
    if (error instanceof KernelLaneLost) {
      expect(calls).toEqual(direct)
      await env.processTable.retireStagedContext(child)
    } else {
      expect(calls).toEqual(direct.concat(RETIRE_CONTEXT))
    }
    expect(kernel.hasPendingStages).toBe(false)
    expect(env.processTable.getProcess(child)).toBeUndefined()
    expect(env.processTable.requireProcess(PARENT).alive).toBe(true)
  } finally {
    await env.dispose()
  }
}

test("a snapshot request refuses a well-formed ordinary result", () =>
  directOnly(
    true,
    (ctrl) => {
      flags(NO_FLAGS)(ctrl)
      new Uint8Array(ctrl.buffer, LANE_CONTROL_BYTES, EMPTY_RESULT_BYTES).fill(0)
      length(EMPTY_RESULT_BYTES)(ctrl)
    },
    { errno: EIO, message: "Invalid stage reply" },
  ))

test("a request without MAY_PEND refuses a zero-byte acknowledgement", () =>
  directOnly(
    false,
    (ctrl) => {
      flags(STAGE_PENDING)(ctrl)
      length(FRAME_LEN_NONE)(ctrl)
    },
    { errno: EIO, message: "Unexpected pending stage" },
  ))

test("owner loss takes precedence over malformed success fields", () =>
  directOnly(
    false,
    (ctrl) => {
      staleErrorFields(ctrl)
      Atomics.store(ctrl, WORD_ERRNO, ERRNO_OWNER_LOST)
    },
    { published: true, message: "filesystem kernel is lost" },
  ))

// Queue two requests together. The first open stays held through the second child's
// failure. A corrupt scan has no such child identity and must settle both waiters.
async function siblings(target: number, corrupt: (ctrl: Int32Array, sibling: number) => void) {
  const { image, root } = makeS2a2OwnerEnv({ contextKey: PARENT })
  const first = Atomics.load(new Int32Array(image.root.vfsAllocator), IdentityCounter.NEXT_CONTEXT)
  const second = first + 1
  const resume = Promise.withResolvers<void>()
  let opens = 0
  const env = await createKernelEnv({
    async openWithContent(attempt, suspend) {
      opens++
      if (opens === 1 || target === STAGED_READY) await holdOpen(suspend()!, resume)
      else if (target === COLLECT_STAGED) suspend()
      return attempt()
    },
  })
  const launches: OwnerLaunchPayload[] = []
  const reports: unknown[] = []
  const retired: number[] = []
  let corrupted = false
  env.attachGuest(image.caller)
  const { kernel, sab } = await env.attachAuthority(async (step) => {
    const op = Atomics.load(ctrl, WORD_OPCODE)
    if (step === "publishing" && op === RETIRE_CONTEXT)
      retired.push(Atomics.load(ctrl, WORD_ARG1_LO))
    if (step !== "waiting" || op !== target || corrupted) return
    await awaitReply(ctrl)
    if (target !== STAGED_READY && Atomics.load(ctrl, WORD_RES_LO) !== second) return
    corrupt(ctrl, first)
    corrupted = true
  })
  const ctrl = new Int32Array(sab)
  const host = {
    kernel,
    launch: (payload: OwnerLaunchPayload) => launches.push(payload),
    report: (error: unknown) => reports.push(error),
  }
  const held = serveSpawn(image, request({}), host, { id: 1 })
  const other = serveSpawn(image, request({}), host, { id: 2 })
  try {
    expect(await other).toBe(-EIO)
    expect(corrupted).toBe(true)
    expect(env.processTable.getProcess(second)).toBeUndefined()
    expect(launches).toEqual([])
    const signal = image.spawnCancel!.signal
    if (target === STAGED_READY) {
      expect(await held).toBe(-EIO)
      expect(retired.toSorted()).toEqual([first, second])
      expect(env.processTable.getProcess(first)).toBeUndefined()
      expect(readAdmission(root.directory).active).toBe(0n)
    } else {
      expect(retired).toEqual([second])
      expect(kernel.hasPendingStages).toBe(true)
      expect(getEventListeners(signal, "abort")).toHaveLength(1)
      expect(readAdmission(root.directory).active).toBe(1n)
      expect(env.processTable.requireProcess(first).continuation).toBeDefined()
      resume.resolve()
      expect(await held).toBeGreaterThan(0)
      expect(launches).toMatchObject([{ contextKey: first }])
      expect(env.processTable.requireProcess(first).continuation).toBeUndefined()
    }
    expect(reports).toEqual([])
    expect(kernel.hasPendingStages).toBe(false)
    expect(getEventListeners(signal, "abort")).toHaveLength(0)
    expect(Atomics.load(ctrl, WORD_REPLY_KICK_ARMED)).toBe(KickFlag.DISARMED)
    expect(Atomics.notify(ctrl, WORD_WAIT_SEQ)).toBe(0)
  } finally {
    image.spawnCancel?.abort()
    resume.resolve()
    await Promise.allSettled([held, other])
    try {
      for (const launch of launches) releaseDirectoryStampUnit(launch.stamp)
      if (env.processTable.getProcess(first)) await kernel.retireStagedContext(first)
      if (env.processTable.getProcess(second)) await kernel.retireStagedContext(second)
      expect(readAdmission(root.directory).active).toBe(0n)
    } finally {
      await env.dispose()
    }
  }
}

function echoSibling(ctrl: Int32Array, sibling: number) {
  Atomics.store(ctrl, WORD_RES_LO, sibling)
}

for (const target of [STAGE_CONTEXT, COLLECT_STAGED]) {
  const label = target === STAGE_CONTEXT ? "direct" : "collected"
  test(`a ${label} echo naming a waiting sibling retires only the requested key`, () =>
    siblings(target, echoSibling))
  test(`a malformed ${label} result leaves a waiting sibling live`, () =>
    siblings(target, length(FRAME_LEN_NONE)))
}

test("an invalid ready scan rejects all outstanding stages on the attachment", () =>
  siblings(STAGED_READY, length(1)))
