import { afterEach, expect, test } from "bun:test"
import { PARK_LANE_BYTES, ParkLaneWord } from "../core/control/park-lane.js"
import { RuntimeSignalMode } from "../core/control/signal-restart.js"
import { controlLoad } from "../proc/control.js"
import { directoryState } from "../proc/directory.js"
import { hasWaitContEvent, hasWaitStopEvent, readOutcome } from "../proc/outcome.js"
import type { OwnerRequestLane } from "../proc/owner/lane.js"
import { OwnerPageType } from "../proc/owner/message-types.js"
import {
  encodeOwnerKillGroup,
  encodeOwnerKillPid,
  encodeOwnerSetpgid,
  encodeOwnerSignalDisposition,
  encodeOwnerSignalMask,
  encodeOwnerSigqueue,
} from "../proc/owner/request-codec.js"
import { jobStopToken, SIGNAL_ANY_PENDING, signalBit, SignalMaskHow } from "../proc/signals.js"
import { ProcessExitKind, Signal } from "../proc/types.js"
import { laneResult, ownerWithThreads, THREAD_IMAGE } from "./fixtures/owner-thread.ts"
import { reserveOwnerChild } from "./owner-harness.ts"

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const run of cleanup.splice(0)) run()
})

async function send(lane: OwnerRequestLane, body: Uint8Array) {
  expect(await laneResult(lane, lane.publish(body))).toBe(0)
}

type Row = ReturnType<typeof directoryState>

function park(row: Row, lane: SharedArrayBuffer) {
  const token = jobStopToken(controlLoad(row.signals.jobStop!, 0))
  expect(token).toBeGreaterThan(0)
  Atomics.store(new Int32Array(lane), ParkLaneWord.STOP_ACK, token)
}

async function processWithParent(count = 0) {
  const f = await ownerWithThreads(cleanup, count)
  const row = directoryState(f.child)
  const kill = (signal: number) => send(f.leaderLane, encodeOwnerKillPid(row.pid, signal))
  const pending = (signal: number) =>
    (controlLoad(row.signals.signalState, signal) & SIGNAL_ANY_PENDING) !== 0
  const stopped = async () => {
    await kill(Signal.SIGSTOP)
    park(row, f.mainPark)
    for (const thread of f.secondaries) park(row, thread.parkLane)
    // The probe rings the doorbell for the owner to observe all acknowledgements.
    await kill(0)
    expect(hasWaitStopEvent(row.signals.outcome)).toBe(true)
  }
  return { ...f, row, kill, pending, stopped }
}

test("a stopped leader keeps the lowest fatal default until continued", async () => {
  const f = await processWithParent()
  await f.stopped()
  await f.kill(Signal.SIGRTMAX)
  await f.kill(Signal.SIGTERM)
  await f.kill(Signal.SIGTERM)
  expect(readOutcome(f.row.signals.outcome)).toBeNull()
  expect(f.pending(Signal.SIGRTMAX)).toBe(true)
  expect(f.pending(Signal.SIGTERM)).toBe(true)
  await f.kill(Signal.SIGCONT)
  expect(readOutcome(f.row.signals.outcome)).toMatchObject({
    kind: ProcessExitKind.SIGNALED,
    code: Signal.SIGTERM,
  })
  expect(f.pending(Signal.SIGTERM)).toBe(false)
  expect(f.pages).toContainEqual(
    expect.objectContaining({
      type: OwnerPageType.SIGNAL_NOTICE,
      fatalPids: [f.row.pid],
      signal: Signal.SIGTERM,
    }),
  )
})

test("a queued default cannot beat KILL while the process is stopped", async () => {
  const f = await processWithParent(2)
  await f.stopped()
  await send(f.leaderLane, encodeOwnerSigqueue(f.row.pid, Signal.SIGUSR2, 42))
  expect(f.pending(Signal.SIGUSR2)).toBe(true)
  await f.kill(Signal.SIGKILL)
  expect(readOutcome(f.row.signals.outcome)?.code).toBe(Signal.SIGKILL)
  expect(hasWaitContEvent(f.row.signals.outcome)).toBe(false)
})

test("a group send leaves each stopped process to apply its own mask on continue", async () => {
  const f = await processWithParent(1)
  const sibling = reserveOwnerChild(f.leader)
  const lane = new SharedArrayBuffer(PARK_LANE_BYTES)
  const peer = f.register(
    THREAD_IMAGE + 1,
    sibling,
    { contextKey: 2, uid: 0, gid: 0, umask: 0 },
    lane,
  )
  const other = directoryState(sibling)
  await send(f.main, encodeOwnerSetpgid(0, 0))
  await send(peer, encodeOwnerSetpgid(0, f.row.pid))
  await send(peer, encodeOwnerSignalMask(SignalMaskHow.BLOCK, signalBit(Signal.SIGTERM)))
  const group = (signal: number) => send(f.leaderLane, encodeOwnerKillGroup(f.row.pid, signal))
  await group(Signal.SIGSTOP)
  park(f.row, f.mainPark)
  park(f.row, f.secondaries[0]!.parkLane)
  park(other, lane)
  await f.kill(0)
  await group(Signal.SIGTERM)
  for (const row of [f.row, other]) expect(hasWaitStopEvent(row.signals.outcome)).toBe(true)
  await group(Signal.SIGCONT)
  expect(readOutcome(f.row.signals.outcome)?.code).toBe(Signal.SIGTERM)
  expect(hasWaitContEvent(other.signals.outcome)).toBe(true)
  await send(peer, encodeOwnerSignalMask(SignalMaskHow.UNBLOCK, signalBit(Signal.SIGTERM)))
  expect(readOutcome(other.signals.outcome)?.code).toBe(Signal.SIGTERM)
})

test("a stop and a blocked continue flush each other without losing unrelated signals", async () => {
  const f = await processWithParent()
  const mask = signalBit(Signal.SIGCONT) | signalBit(Signal.SIGCHLD)
  await send(f.main, encodeOwnerSignalMask(SignalMaskHow.BLOCK, mask))
  await send(f.main, encodeOwnerSignalDisposition(Signal.SIGUSR1, RuntimeSignalMode.IGNORE))
  await send(f.main, encodeOwnerSignalDisposition(Signal.SIGUSR2, RuntimeSignalMode.HANDLE))
  await f.kill(Signal.SIGCONT)
  expect(f.pending(Signal.SIGCONT)).toBe(true)
  await f.stopped()
  expect(f.pending(Signal.SIGCONT)).toBe(false)
  for (const signal of [Signal.SIGSTOP, Signal.SIGTSTP, Signal.SIGCHLD, Signal.SIGUSR2]) {
    await f.kill(signal)
    expect(f.pending(signal)).toBe(true)
  }
  for (const signal of [Signal.SIGWINCH, Signal.SIGUSR1]) {
    await f.kill(signal)
    expect(f.pending(signal)).toBe(false)
  }
  await f.kill(Signal.SIGCONT)
  expect(hasWaitContEvent(f.row.signals.outcome)).toBe(true)
  expect(f.pending(Signal.SIGSTOP)).toBe(false)
  expect(f.pending(Signal.SIGTSTP)).toBe(false)
  expect(f.pending(Signal.SIGCHLD)).toBe(true)
  expect(f.pending(Signal.SIGUSR2)).toBe(true)
  expect(f.pending(Signal.SIGCONT)).toBe(true)
})

test("a fatal signal waits when its only unblocked recipient parked before the stop completed", async () => {
  const f = await processWithParent(1)
  const thread = f.secondaries[0]!
  await send(thread.lane, encodeOwnerSignalMask(SignalMaskHow.BLOCK, signalBit(Signal.SIGTERM)))
  await f.kill(Signal.SIGSTOP)
  park(f.row, f.mainPark)
  await f.kill(Signal.SIGTERM)
  expect(hasWaitStopEvent(f.row.signals.outcome)).toBe(false)
  expect(f.pending(Signal.SIGTERM)).toBe(true)
  park(f.row, thread.parkLane)
  await f.kill(0)
  expect(hasWaitStopEvent(f.row.signals.outcome)).toBe(true)
  await f.kill(Signal.SIGCONT)
  expect(readOutcome(f.row.signals.outcome)?.code).toBe(Signal.SIGTERM)
})

test.each([
  Signal.SIGILL,
  Signal.SIGTRAP,
  Signal.SIGBUS,
  Signal.SIGFPE,
  Signal.SIGSEGV,
  Signal.SIGSYS,
])("pending signal %i takes precedence over HUP on continue", async (signal) => {
  const f = await processWithParent()
  await f.stopped()
  await f.kill(Signal.SIGHUP)
  await f.kill(signal)
  await f.kill(Signal.SIGCONT)
  expect(readOutcome(f.row.signals.outcome)?.code).toBe(signal)
})
