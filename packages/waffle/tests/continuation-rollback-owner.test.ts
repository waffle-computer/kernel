import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { EAGAIN, ENOMEM } from "../core/control/errno.js"
import { PARK_LANE_BYTES, PermitState } from "../core/control/park-lane.js"
import { RuntimeSignalMode } from "../core/control/signal-restart.js"
import { controlLoad } from "../proc/control.js"
import { abortDirectoryFork, directoryState } from "../proc/directory.js"
import { phaseToken, RowPhase, STAMP_WITNESS } from "../proc/directory/admission.js"
import {
  ArbiterState,
  epochAdmits,
  MAIN_THREAD_ID,
  readArbiter,
} from "../proc/directory/arbiter.js"
import { slotTable, slotToken, slotWord } from "../proc/directory/state.js"
import { ProcessIdentityAllocator } from "../proc/identity.js"
import { claimOutcome, publishSelected, readOutcome, selectOutcome } from "../proc/outcome.js"
import { reserveForkChild } from "../proc/owner/fork.js"
import { allocateOwnerRequestArea, OwnerRequestLane } from "../proc/owner/lane.js"
import { OwnerControlType, OwnerPageType } from "../proc/owner/message-types.js"
import { encodeOwnerSignalDisposition } from "../proc/owner/request-codec.js"
import { selectContinuationKill } from "../proc/owner/service.js"
import { signalDisposition } from "../proc/signals.js"
import { ProcessErrno, ProcessExitKind, Signal } from "../proc/types.js"
import { ROOT_CALLER } from "../vfs/types.js"
import {
  continuationOwner,
  finish,
  permit,
  reserve,
  result,
} from "./fixtures/continuation-owner.js"
import { eventually, HANG_CAP_MS, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import { readAdmission } from "./fixtures/s2a2-harness.js"
import { createKernelEnv } from "./helpers/authority-kernel-env.js"

setDefaultTimeout(TEST_CAP_MS)
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
})

type Fixture = Awaited<ReturnType<typeof continuationOwner>>
type Restoring = Awaited<ReturnType<Fixture["restoring"]>>
const OTHER_ROOT = { key: 12, contextKey: 12 }
const OTHER_IMAGE = 13
const SUCCESSOR_IMAGE = 14
const SUCCESSOR_CONTEXT = 15
const ARMED = 1
const EXIT = { kind: ProcessExitKind.EXITED, code: 23 } as const
const KILLED = { kind: ProcessExitKind.SIGNALED, code: Signal.SIGKILL } as const
const FAILURE = new Error("restore refused")
const UNPROVED = new Error("page release unproved")
const DIAGNOSIS = "fork: abort cleanup failed"

function reserved(f: Fixture, attempt: Restoring["attempt"]) {
  const { pid } = attempt.reservation
  const { directory } = f.leader
  const slot = attempt.transport!.slot
  const table = slotTable(directory, false)
  expect(slotToken(table, slot)).toBe(phaseToken(pid, RowPhase.RESERVED))
  expect(f.lookup(pid)).toBeUndefined()
  expect(f.procfs.getProcess(pid)).toBeUndefined()
  return slotWord(table, slot, STAMP_WITNESS, pid)
}

async function atRestore(f: Fixture) {
  const pending = controlLoad(f.main.row.jobPending)
  const request = await f.restoring()
  const { attempt } = request
  expect(permit(attempt.child)).toBe(PermitState.PENDING)
  expect(readAdmission(f.leader.directory)).toMatchObject({ active: 0n, reserved: 1n })
  expect(reserved(f, attempt)).not.toBe(ARMED)
  return { ...request, pending }
}

function unproved(f: Fixture) {
  f.hooks.rollback = async () => {
    throw UNPROVED
  }
}

async function failedJoin(f: Fixture, attempt: Restoring["attempt"], id: number) {
  await eventually(() => f.diagnostics().length, 1)
  expect(f.errors).toEqual([])
  expect(f.diagnostics()[0]).toMatchObject({
    message: DIAGNOSIS,
    attempt: attempt.reservation,
    cleanup: expect.stringContaining(UNPROVED.message),
  })
  expect(f.main.lane.nextId).toBe(id + 1)
  expect(f.main.lane.result(id)).toBeUndefined()
  expect(attempt.rollbacks).toHaveLength(1)
  expect(attempt.adoptions).toEqual([])
  expect(f.pages.some((m) => m.type === OwnerPageType.FAULT)).toBe(false)
}

async function pinned(
  f: Fixture,
  request: Awaited<ReturnType<typeof atRestore>>,
  converted = false,
) {
  const { attempt, id, pending } = request
  await failedJoin(f, attempt, id)
  expect(permit(attempt.child)).toBe(PermitState.REVOKED)
  expect(controlLoad(f.main.row.jobPending)).toBe(pending)
  // armedDirectoryStampUnits only includes LIVE rows. Read this RESERVED slot by PID.
  const witness = reserved(f, attempt)
  if (converted) {
    expect(witness).toBe(ARMED)
    expect(readAdmission(f.leader.directory)).toMatchObject({ active: 1n, reserved: 0n })
    return
  }
  expect(witness).not.toBe(ARMED)
  expect(readAdmission(f.leader.directory)).toMatchObject({ active: 0n, reserved: 1n })
}

function sealRequest(f: Fixture) {
  const { registration, transport } = f.main
  const id = f.pages.length + 1
  return {
    type: OwnerControlType.EXEC_SEAL,
    root: f.rootKey,
    id,
    key: registration.key,
    slot: transport.slot,
    pid: transport.pid,
    generation: transport.generation,
    threadCpuMicros: 0,
  } as const
}

function seal(f: Fixture, request = sealRequest(f)) {
  const { id } = request
  f.service.handle(request)
  const message = f.pages.at(-1)
  if (message?.type !== OwnerPageType.EXEC_SEALED || message.id !== id)
    throw Error("missing seal decision")
  return message
}

// A posted page request is a separate turn. Sample the row at delivery, before dispatch.
async function queueSeal(f: Fixture, expected: typeof KILLED | null) {
  const { port1: page, port2: owner } = new MessageChannel()
  const request = sealRequest(f)
  const reply = Promise.withResolvers<ReturnType<typeof seal>>()
  const cancel = () => reply.reject(new Error("exec seal request did not complete"))
  const timer = setTimeout(cancel, HANG_CAP_MS)
  cleanup.push(async () => cancel())
  owner.onmessage = (event: MessageEvent<typeof request>) => {
    try {
      expect(event.data).toEqual(request)
      const prior = readOutcome(f.main.row.signals.outcome)
      if (expected) expect(prior).toMatchObject(expected)
      else expect(prior).toBeNull()
      reply.resolve(seal(f, event.data))
    } catch (error) {
      reply.reject(error)
    }
  }
  try {
    page.postMessage(request)
    return await reply.promise
  } finally {
    clearTimeout(timer)
    owner.close()
    page.close()
  }
}

function killNotices(f: Fixture) {
  return f.pages.filter(
    (m) => m.type === OwnerPageType.SIGNAL_NOTICE && m.signal === Signal.SIGKILL,
  )
}

async function disposition(lane: OwnerRequestLane, state: Fixture["main"]["row"], mode: number) {
  const id = lane.publish(encodeOwnerSignalDisposition(Signal.SIGUSR1, mode))
  expect(await result(lane, id)).toBe(0)
  expect(signalDisposition(state.signals.signalState, Signal.SIGUSR1)).toBe(mode)
  expect(readOutcome(state.signals.outcome)).toBeNull()
}

for (const proved of [true, false]) {
  test(`independent root remains serviceable after ${proved ? "proved" : "unproved"} rollback`, async () => {
    const f = await continuationOwner(cleanup)
    const sibling = f.anotherRoot(OTHER_ROOT)
    const row = directoryState(sibling.leader)
    expect(row.rootPid).not.toBe(f.main.row.rootPid)
    expect(sibling.leader.directory).not.toBe(f.leader.directory)
    const caller = { ...ROOT_CALLER, contextKey: OTHER_ROOT.contextKey }
    f.env.attachGuest(caller)
    const lane = sibling.register(OTHER_IMAGE, sibling.leader, caller)
    await disposition(lane, row, RuntimeSignalMode.IGNORE)
    const request = await atRestore(f)
    if (!proved) unproved(f)
    request.attempt.fail(FAILURE)
    if (proved) {
      expect(await result(f.main.lane, request.id)).toBe(-EAGAIN)
      expect(f.errors).toEqual([])
      expect(readAdmission(f.leader.directory)).toMatchObject({ active: 0n, reserved: 0n })
      expect(readOutcome(f.main.row.signals.outcome)).toBeNull()
    } else {
      await pinned(f, request)
      expect(readOutcome(f.main.row.signals.outcome)).toMatchObject(KILLED)
    }
    await disposition(lane, row, RuntimeSignalMode.DEFAULT)
    expect(readAdmission(sibling.leader.directory)).toMatchObject({ active: 0n, reserved: 0n })
  })
}

test("cleanup selects the parent exit before a later exec seal", async () => {
  const f = await continuationOwner(cleanup)
  const request = await atRestore(f)
  unproved(f)
  request.attempt.fail(FAILURE)
  await pinned(f, request)
  expect(readOutcome(f.main.row.signals.outcome)).toMatchObject(KILLED)
  expect(seal(f)).toMatchObject({ ok: false, errno: ProcessErrno.SRCH })
  expect(readArbiter(f.main.row.signals.arbiter).kind).toBe(ArbiterState.EXITING)
  expect(readOutcome(f.main.row.signals.outcome)).toMatchObject(KILLED)
})

test("a queued page seal loses to cleanup in the kernel stop turn", async () => {
  const f = await continuationOwner(cleanup)
  const request = await atRestore(f)
  unproved(f)
  request.attempt.fail(FAILURE)
  // Hold the release fence until the kernel has stopped. Releasing it schedules cleanup
  // in this turn, before the next page message, without a hook inside the guard.
  f.service.handle({ type: OwnerControlType.VFS_OWNER_LOST })
  await f.env.processTable.exitAll()
  f.service.handle({ type: OwnerControlType.KERNEL_STOPPED })
  const { signals, imageAdmission, execCommitted } = f.main.row
  expect(readArbiter(signals.arbiter).kind).toBe(ArbiterState.RUNNING)
  expect(readOutcome(signals.outcome)).toBeNull()
  expect(controlLoad(imageAdmission)).toBe(f.main.transport.generation)
  expect(f.errors).toEqual([])
  expect(await queueSeal(f, KILLED)).toMatchObject({ ok: false, errno: ProcessErrno.SRCH })
  expect(readOutcome(signals.outcome)).toMatchObject(KILLED)
  expect(readArbiter(signals.arbiter).kind).toBe(ArbiterState.EXITING)
  expect(controlLoad(imageAdmission)).toBe(f.main.transport.generation)
  expect(controlLoad(execCommitted)).toBe(0)
  const parent = f.main.transport.pid
  expect(killNotices(f)).toMatchObject([{ pids: [parent], fatalPids: [parent] }])
  await pinned(f, request)
})

test("exec seals the source while rollback is joining the page", async () => {
  const f = await continuationOwner(cleanup)
  const request = await atRestore(f)
  const join = Promise.withResolvers<void>()
  cleanup.push(async () => join.reject(UNPROVED))
  f.hooks.rollback = () => join.promise
  request.attempt.fail(FAILURE)
  try {
    expect(request.attempt.rollbacks).toEqual([FAILURE])
    expect((await queueSeal(f, null)).ok).toBe(true)
  } finally {
    join.reject(UNPROVED)
  }
  await pinned(f, request)
  expect(readArbiter(f.main.row.signals.arbiter)).toEqual({
    kind: ArbiterState.EXECING,
    tid: MAIN_THREAD_ID,
  })
  expect(controlLoad(f.main.row.imageAdmission)).toBe(-f.main.transport.generation)
  expect(readOutcome(f.main.row.signals.outcome)).toBeNull()
  expect(killNotices(f)).toEqual([])
})

test("a retired source cannot kill the replacement registered before rollback settles", async () => {
  const f = await continuationOwner(cleanup)
  const request = await atRestore(f)
  const join = Promise.withResolvers<void>()
  f.hooks.rollback = () => join.promise
  request.attempt.fail(FAILURE)
  const { registration, transport } = f.main
  const { pid, slot, directory, generation } = transport
  const root = f.rootKey
  const key = registration.key
  const successor = {
    ...allocateOwnerRequestArea(),
    key: SUCCESSOR_IMAGE,
    parkLane: new SharedArrayBuffer(PARK_LANE_BYTES),
    vfsLaneId: SUCCESSOR_IMAGE,
  }
  const caller = { ...ROOT_CALLER, contextKey: SUCCESSOR_CONTEXT }
  try {
    expect(seal(f).ok).toBe(true)
    f.service.handle({ type: OwnerControlType.RETIRE_IMAGE, key })
    f.service.handle({
      type: OwnerControlType.IMAGE_STOPPED,
      root,
      pid,
      logicalPid: pid,
      generation,
      key,
    })
    f.env.attachGuest(caller)
    const id = f.pages.length + 1
    f.service.handle({
      type: OwnerControlType.EXEC_COMMIT,
      root,
      pid,
      slot,
      generation,
      id,
      guest: true,
      contextKey: caller.contextKey,
    })
    expect(f.pages.at(-1)).toMatchObject({
      type: OwnerPageType.EXEC_COMMITTED,
      id,
      ok: true,
      fatal: 0,
    })
    expect(controlLoad(f.main.row.imageAdmission)).toBe(-generation)
    f.service.handle({
      type: OwnerControlType.IMAGE,
      root,
      pid,
      slot,
      directory,
      generation: generation + 1,
      ...successor,
      caller,
      contextKey: caller.contextKey,
    })
    expect(permit(successor)).toBe(PermitState.GRANTED)
  } finally {
    join.reject(UNPROVED)
  }
  await pinned(f, request)
  expect(killNotices(f)).toEqual([])
  expect(controlLoad(f.main.row.imageAdmission)).toBe(generation + 1)
  expect(readArbiter(f.main.row.signals.arbiter).kind).toBe(ArbiterState.RUNNING)
  await disposition(
    new OwnerRequestLane(successor, f.doorbell),
    f.main.row,
    RuntimeSignalMode.IGNORE,
  )
})

test("cleanup leaves a published terminal result alone", async () => {
  const f = await continuationOwner(cleanup)
  const request = await atRestore(f)
  unproved(f)
  const word = f.main.row.signals.outcome
  claimOutcome(word, EXIT)
  request.attempt.fail(FAILURE)
  await pinned(f, request)
  expect(readOutcome(word)).toMatchObject(EXIT)
  expect(killNotices(f)).toEqual([])
})

// A second claimant could publish the winning status without changing it.
// Cleanup must skip this parent entirely while its original writer drains.
test("a prior terminal selection still draining output is left to its original publisher", async () => {
  const f = await continuationOwner(cleanup)
  const request = await atRestore(f)
  unproved(f)
  const word = f.main.row.signals.outcome
  expect(selectOutcome(word, EXIT)).toMatchObject(EXIT)
  expect(readOutcome(word)).toBeNull()
  request.attempt.fail(FAILURE)
  await pinned(f, request)
  const beforePublication = readOutcome(word)
  expect(publishSelected(word)).toBe(true)
  expect(readOutcome(word)).toMatchObject(EXIT)
  expect({
    beforePublication,
    killNotices: killNotices(f),
  }).toEqual({ beforePublication: null, killNotices: [] })
})

test("proc_exit can win after the admission check without cleanup publishing it", async () => {
  const f = await continuationOwner(cleanup)
  const { signals, imageAdmission } = f.main.row
  const { arbiter, outcome } = signals
  expect(epochAdmits(arbiter, imageAdmission, f.main.transport.generation)).toBe(true)
  // The same numeric code as SIGKILL is still an ordinary exit.
  const exit = { kind: ProcessExitKind.EXITED, code: Signal.SIGKILL } as const
  expect(selectOutcome(outcome, exit)).toMatchObject(exit)
  expect(selectContinuationKill(outcome)).toBe(false)
  expect(readOutcome(outcome)).toBeNull()
  expect(publishSelected(outcome)).toBe(true)
  expect(readOutcome(outcome)).toMatchObject(exit)
})

test("the original writer publishes an exit selected during the rollback join", async () => {
  const f = await continuationOwner(cleanup)
  const request = await atRestore(f)
  const join = Promise.withResolvers<void>()
  f.hooks.rollback = () => join.promise
  request.attempt.fail(FAILURE)

  const { outcome, arbiter } = f.main.row.signals
  try {
    expect(request.attempt.rollbacks).toEqual([FAILURE])
    expect(selectOutcome(outcome, EXIT)).toMatchObject(EXIT)
    expect(readArbiter(arbiter).kind).toBe(ArbiterState.EXITING)
    expect(readOutcome(outcome)).toBeNull()
  } finally {
    join.reject(UNPROVED)
  }

  await pinned(f, request)
  expect(readOutcome(outcome)).toBeNull()
  expect(killNotices(f)).toEqual([])
  expect(claimOutcome(outcome, EXIT)).toMatchObject(EXIT)
  expect(readOutcome(outcome)).toMatchObject(EXIT)
})

test("failed cleanup at the last publication check retains one converted stamp and undoes the job increment", async () => {
  const f = await continuationOwner(cleanup)
  const request = await atRestore(f)
  const samples: number[] = []
  unproved(f)
  f.hooks.onFailureCheck = () => {
    if (!readAdmission(f.leader.directory).active) return
    samples.push(controlLoad(f.main.row.jobPending))
    request.attempt.failed = true
  }
  request.ready()
  await pinned(f, request, true)
  expect(samples).toEqual([request.pending + 1])
  expect(readOutcome(f.main.row.signals.outcome)).toMatchObject(KILLED)
})

test("unproved preparation cleanup preserves the initiating value and withholds the finish reply", async () => {
  const f = await continuationOwner(cleanup)
  const cause = {
    toString(): never {
      throw new Error("cannot stringify")
    },
  }
  const prepareGate = Promise.withResolvers<void>()
  f.hooks.prepare = async () => {
    await prepareGate.promise
    throw cause
  }
  unproved(f)
  const pending = controlLoad(f.main.row.jobPending)
  const reserveId = reserve(f.main.lane)
  expect(await result(f.main.lane, reserveId)).toBe(0)
  const attempt = f.tickets[0]!
  const id = finish(f.main.lane, reserveId)
  prepareGate.resolve()
  await failedJoin(f, attempt, id)
  expect(attempt.rollbacks[0]).toBe(cause)
  expect(f.diagnostics()[0]?.primary).toContain("without a string form")
  expect(readOutcome(f.main.row.signals.outcome)).toMatchObject(KILLED)
  expect(controlLoad(f.main.row.jobPending)).toBe(pending)
  expect(reserved(f, attempt)).not.toBe(ARMED)
  expect(readAdmission(f.leader.directory)).toMatchObject({ active: 0n, reserved: 1n })
})

test("rollback with a missing reservation tag leaves the replacement and its credit alone", async () => {
  const f = await continuationOwner(cleanup)
  const { attempt, id, pending } = await atRestore(f)
  const original = attempt.transport!
  const { directory, identity } = f.leader
  // Reuse the slot through the directory allocator while the page join is outstanding.
  const join = Promise.withResolvers<void>()
  f.hooks.rollback = () => join.promise
  attempt.fail(FAILURE)
  let replacement: ReturnType<typeof reserveForkChild> | undefined
  try {
    expect(attempt.rollbacks).toEqual([FAILURE])
    expect(abortDirectoryFork(original)).toBe(true)
    replacement = reserveForkChild({
      directory,
      identities: new ProcessIdentityAllocator(identity),
    })
    expect(replacement.slot).toBe(original.slot)
    expect(replacement.pid).not.toBe(original.pid)
    join.resolve()
    await eventually(() => f.diagnostics().length, 1)
    expect(f.diagnostics()[0]).toMatchObject({
      attempt: attempt.reservation,
      message: DIAGNOSIS,
      primary: expect.stringContaining(FAILURE.message),
      cleanup: expect.stringContaining("reserved child identity lost during rollback"),
    })
    expect(f.errors).toEqual([])
    expect(f.main.lane.nextId).toBe(id + 1)
    expect(f.main.lane.result(id)).toBeUndefined()
    expect(attempt.adoptions).toEqual([])
    expect(permit(attempt.child)).toBe(PermitState.REVOKED)
    expect(controlLoad(f.main.row.jobPending)).toBe(pending)
    expect(readOutcome(f.main.row.signals.outcome)).toMatchObject(KILLED)
    expect(killNotices(f)).toHaveLength(1)
    const table = slotTable(directory, false)
    expect(slotToken(table, original.slot)).toBe(phaseToken(replacement.pid, RowPhase.RESERVED))
    expect(slotWord(table, original.slot, STAMP_WITNESS, replacement.pid)).not.toBe(ARMED)
    expect(readAdmission(directory)).toMatchObject({ active: 0n, reserved: 1n })
  } finally {
    join.resolve()
    if (replacement) expect(abortDirectoryFork(replacement)).toBe(true)
  }
  expect(readAdmission(directory)).toMatchObject({ active: 0n, reserved: 0n })
})

test("abort during in-flight non-threaded stageContext waits for staging before fencing the child context", async () => {
  const env = await createKernelEnv()
  const preparedEntered = Promise.withResolvers<void>()
  const releasePrepared = Promise.withResolvers<void>()
  const order: string[] = []
  const originalStage = env.processTable.stageContext.bind(env.processTable)
  const originalRetire = env.processTable.retireContext.bind(env.processTable)
  let childContextKey = 0
  env.processTable.stageContext = async (req, suspend) => {
    const res = await originalStage(req, suspend)
    if (req.childContextKey === childContextKey) order.push("stage")
    return res
  }
  env.processTable.retireContext = async (contextKey, successor) => {
    if (contextKey === childContextKey) order.push("retire")
    return originalRetire(contextKey, successor)
  }

  const f = await continuationOwner(cleanup, {
    env,
    barrier: async (step) => {
      if (step !== "prepared") return
      preparedEntered.resolve()
      await releasePrepared.promise
    },
  })
  cleanup.push(() => env.dispose())

  const id = reserve(f.main.lane)
  await preparedEntered.promise
  const attempt = f.tickets[0]!
  expect(attempt).toBeDefined()
  childContextKey = attempt.reservation.contextKey

  // Page refuses budget asynchronously while runStagePhase is paused before stageContext.
  attempt.fail(new RangeError("injected budget refusal"))
  await eventually(() => attempt.rollbacks.length, 1)

  // Rollback must not invoke fenceContext or return -ENOMEM before in-flight staging settles.
  await Promise.resolve()
  await Promise.resolve()
  expect(order).toEqual([])
  expect(f.main.lane.result(id)).toBeUndefined()

  releasePrepared.resolve()
  expect(await result(f.main.lane, id)).toBe(-ENOMEM)
  expect(order).toEqual(["stage", "retire"])
  expect(env.processTable.getProcess(childContextKey)).toBeUndefined()
  expect(f.errors).toEqual([])
  expect(f.diagnostics()).toEqual([])
  expect(readAdmission(f.leader.directory)).toMatchObject({ active: 0n, reserved: 0n })
})
