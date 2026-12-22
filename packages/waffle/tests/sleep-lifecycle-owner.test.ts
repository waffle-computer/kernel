import { afterEach, expect, spyOn, test } from "bun:test"
import { EAGAIN } from "../core/control/errno.ts"
import { PermitState } from "../core/control/park-lane.ts"
import { controlLoad, controlStore } from "../proc/control.ts"
import {
  directoryState,
  findDirectoryProcess,
  releaseDirectoryStampUnit,
} from "../proc/directory.ts"
import { directoryRow, RunState } from "../proc/directory/admission.ts"
import { cpuAccount, inheritedThreadCpuTime } from "../proc/directory/cpu-time.ts"
import { claimWaitEvent, hasWaitContEvent, hasWaitStopEvent, readOutcome } from "../proc/outcome.ts"
import { encodeSleepReserve } from "../proc/owner/continuation/sleep-codec.ts"
import { LaneKernel } from "../proc/owner/kernel-lane.ts"
import { OwnerLaneView } from "../proc/owner/lane.ts"
import { OwnerControlType as Control, OwnerPageType as Page } from "../proc/owner/message-types.ts"
import { JOB_STOP_ACK_FUTEX, setSignalDisposition, SignalDisposition } from "../proc/signals.ts"
import {
  ProcessExitKind,
  ProcessWaitStateKind,
  Signal,
  WaitFlag,
  type ProcessExit,
} from "../proc/types.ts"
import { eventually } from "./fixtures/relay-lanes.ts"
import { reserveOwnerChild } from "./owner-harness.ts"
import { sleepOwner } from "./sleep-owner-fixture.ts"

type Owner = Awaited<ReturnType<typeof sleepOwner>>
/** The lane request the guest still waits on, if any, and the messages that arrive too late. */
interface Capture {
  readonly request?: number
  late(): void
}

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const stop of cleanup.splice(0)) await stop()
})

const killed: ProcessExit = { kind: ProcessExitKind.SIGNALED, code: Signal.SIGKILL, status: 137 }
const exited: ProcessExit = { kind: ProcessExitKind.EXITED, code: 1, status: 1 }
const ROOT = 1

const endings: Record<string, (f: Owner) => void> = {
  "root release": (f) => f.release(),
  "boot force stop": (f) => f.force(),
  SIGKILL: (f) => f.signal(Signal.SIGKILL),
  "the capture deadline": (f) => {
    for (const expire of f.deadlines) expire()
  },
  "process exposure": (f) => f.send({ type: Control.SLEEP_DISABLE }),
  "the loss of the filesystem kernel": (f) => f.send({ type: Control.VFS_OWNER_LOST }),
  "image retirement": (f) => f.send({ type: Control.RETIRE_IMAGE, key: f.first.key }),
}

const captures: Record<string, (f: Owner) => Promise<Capture>> = {
  async "the page joins"(f) {
    const attempt = await f.begin()
    function late() {
      attempt.ack()
      attempt.stored()
    }
    return { request: attempt.attemptId, late }
  },
  async "neither half has arrived"(f) {
    const attempt = await f.reserve()
    return { late: attempt.stored }
  },
  async "only the capture has arrived"(f) {
    const attempt = await f.reserve()
    attempt.stored()
    return { late: attempt.stored }
  },
  async "only the finish has arrived"(f) {
    const attempt = await f.reserve()
    const request = attempt.finish()
    const view = new OwnerLaneView(attempt.lane.area)
    await eventually(() => view.pending(), undefined)
    return { request, late: attempt.stored }
  },
}

for (const [ending, end] of Object.entries(endings)) {
  for (const [stage, open] of Object.entries(captures)) {
    test(`${ending} while ${stage} closes the attempt and leaves nothing asleep`, async () => {
      const f = await sleepOwner(cleanup)
      const { request, late } = await open(f)
      end(f)
      expect(f.messages(Page.SLEEP_ABORTED)).toHaveLength(1)
      expect(f.deadlines.size).toBe(0)
      if (request !== undefined) expect(f.first.lane.result(request)).toBe(-EAGAIN)
      late()
      expect(f.messages(Page.SLEEP_COMMITTED)).toHaveLength(0)
      expect(f.messages(Page.SLEEP_TERMINATED)).toHaveLength(0)
    })
  }

  test(`${ending} during the filesystem check never asks the page to join`, async () => {
    const checked = Promise.withResolvers<boolean>()
    const check = spyOn(LaneKernel.prototype, "canSleep").mockReturnValue(checked.promise)
    try {
      const f = await sleepOwner(cleanup)
      const { lane } = f.first
      const id = lane.publish(encodeSleepReserve(f.wait))
      await eventually(() => check.mock.calls.length, 1)
      end(f)
      expect(lane.result(id)).toBe(-EAGAIN)
      expect(f.deadlines.size).toBe(0)
      checked.resolve(true)
      await checked.promise
      await Promise.resolve()
      expect(f.messages(Page.SLEEP_BEGIN)).toHaveLength(0)
      expect(f.messages(Page.SLEEP_ABORTED)).toHaveLength(0)
    } finally {
      check.mockRestore()
    }
  })
}

test("boot force stop with a sleeper selects its outcome and tells the page which process died", async () => {
  const f = await sleepOwner(cleanup)
  const sleepId = await f.sleep()
  f.force()
  expect(f.messages(Page.BOOT_FORCE_STOPPED)).toHaveLength(1)
  expect(readOutcome(f.row.signals.outcome)).toEqual(killed)
  const notices = f.messages(Page.SIGNAL_NOTICE)
  expect(notices.flatMap((notice) => notice.fatalPids)).toContain(f.child.pid)
  f.send({ type: Control.WAKE_REQUEST, sleepId })
  expect(f.messages(Page.WAKE_REQUEST)).toHaveLength(0)
})

test("death while a hidden image restores refuses its permit and never adopts it", async () => {
  const f = await sleepOwner(cleanup)
  await f.sleep()
  f.write()
  const { wake } = f.last(Page.WAKE_REQUEST)
  const hidden = f.register(wake)
  f.signal(Signal.SIGKILL)
  expect(hidden.permit()).toBe(PermitState.REVOKED)
  f.send({ type: Control.WAKE_READY, wake })
  expect(f.messages(Page.WAKE_COMMITTED)).toHaveLength(0)
  expect(f.messages(Page.SLEEP_TERMINATED)).toHaveLength(1)
  expect(f.last(Page.SLEEP_TERMINATED).outcome).toEqual(killed)
  await f.retire(hidden.key)
  f.stopped(hidden.key)
  expect(f.messages(Page.SLEEP_TERMINATED)).toHaveLength(1)
})

test("losing the filesystem kernel ends a sleeper and refuses the image that was waking it", async () => {
  const f = await sleepOwner(cleanup)
  await f.sleep()
  f.write()
  const { wake } = f.last(Page.WAKE_REQUEST)
  const hidden = f.register(wake)
  f.send({ type: Control.VFS_OWNER_LOST })
  expect(hidden.permit()).toBe(PermitState.REVOKED)
  f.send({ type: Control.WAKE_READY, wake })
  f.write()
  expect(f.messages(Page.WAKE_COMMITTED)).toHaveLength(0)
  expect(f.messages(Page.WAKE_REQUEST)).toHaveLength(1)
  expect(f.messages(Page.SLEEP_TERMINATED)).toHaveLength(1)
  expect(f.last(Page.SLEEP_TERMINATED).outcome).toEqual(exited)
})

test.each([Control.VFS_OWNER_LOST, Control.KERNEL_STOPPED])(
  "a sleeper's exit after %s is final, and an earlier signal wins over it",
  async (type) => {
    const f = await sleepOwner(cleanup)
    await f.sleep()
    f.send({ type })
    expect(readOutcome(f.row.signals.outcome)).toEqual(exited)
    f.signal(Signal.SIGTERM)
    expect(readOutcome(f.row.signals.outcome)).toEqual(exited)
    const g = await sleepOwner(cleanup)
    await g.sleep()
    g.signal(Signal.SIGKILL)
    g.send({ type })
    expect(readOutcome(g.row.signals.outcome)).toEqual(killed)
    for (const owner of [f, g]) expect(owner.messages(Page.SLEEP_TERMINATED)).toHaveLength(1)
    expect(g.last(Page.SLEEP_TERMINATED).outcome).toEqual(killed)
  },
)

test("a committed sleep leaves exactly its thread's CPU time, and an aborted one leaves none", async () => {
  const f = await sleepOwner(cleanup)
  const { directory, slot, pid } = f.child
  const inherited = () => inheritedThreadCpuTime(cpuAccount(directoryRow(directory, slot), pid))
  const aborted = await f.reserve()
  aborted.finish(EAGAIN, 5020)
  await eventually(() => f.messages(Page.SLEEP_ABORTED).length, 1)
  expect(inherited()).toBe(0)
  const attempt = await f.reserve()
  attempt.stored()
  attempt.finish(0, 6666)
  await eventually(() => f.messages(Page.SLEEP_COMMITTED).length, 1)
  expect(inherited()).toBe(6666)
})

test("a sleeper stops at once, and wait reports the stop and the continue exactly once", async () => {
  const f = await sleepOwner(cleanup)
  await f.sleep()
  const { outcome } = f.row.signals
  f.signal(Signal.SIGSTOP)
  expect(controlLoad(f.row.runState)).toBe(RunState.STOPPED)
  const stopped = { kind: ProcessWaitStateKind.STOPPED, code: Signal.SIGSTOP }
  expect(claimWaitEvent(outcome, WaitFlag.UNTRACED)).toEqual(stopped)
  expect(claimWaitEvent(outcome, WaitFlag.UNTRACED)).toBeNull()
  f.signal(Signal.SIGCONT)
  expect(hasWaitStopEvent(outcome)).toBe(false)
  const continued = { kind: ProcessWaitStateKind.CONTINUED, code: Signal.SIGCONT }
  expect(claimWaitEvent(outcome, WaitFlag.CONTINUED)).toEqual(continued)
  expect(claimWaitEvent(outcome, WaitFlag.CONTINUED)).toBeNull()
  expect(controlLoad(f.row.runState)).toBe(RunState.SLEEPING)
  expect(f.messages(Page.WAKE_REQUEST)).toHaveLength(0)
})

test("a stop undone before the capturing image acknowledged it reports nothing to wait", async () => {
  const f = await sleepOwner(cleanup)
  await f.reserve()
  const { outcome } = f.row.signals
  f.signal(Signal.SIGSTOP)
  expect(hasWaitStopEvent(outcome)).toBe(false)
  f.signal(Signal.SIGCONT)
  expect(hasWaitStopEvent(outcome)).toBe(false)
  expect(hasWaitContEvent(outcome)).toBe(false)
})

test("a stopped sleeper killed before SIGCONT reports the death and not the stop", async () => {
  const f = await sleepOwner(cleanup)
  await f.sleep()
  f.signal(Signal.SIGSTOP)
  f.write()
  expect(f.messages(Page.WAKE_REQUEST)).toHaveLength(0)
  f.signal(Signal.SIGKILL)
  expect(f.last(Page.SLEEP_TERMINATED).outcome).toEqual(killed)
  expect(hasWaitStopEvent(f.row.signals.outcome)).toBe(false)
  expect(f.messages(Page.WAKE_REQUEST)).toHaveLength(0)
})

test("the old image's late stop leaves its awake successor in the stop quorum", async () => {
  const f = await sleepOwner(cleanup)
  const { sleepId } = await f.commit()
  await f.retire(f.first.key)
  // Input would stay readable and keep the successor from sleeping again.
  f.send({ type: Control.WAKE_REQUEST, sleepId })
  const { wake } = f.last(Page.WAKE_REQUEST)
  const main = f.register(wake)
  f.send({ type: Control.WAKE_READY, wake })
  expect(main.permit()).toBe(PermitState.GRANTED)
  f.stopped(f.first.key)
  // The process word is a fallback for epochs with no registered image. It must not decide here.
  controlStore(f.row.signals.jobStopAck, 0, JOB_STOP_ACK_FUTEX)
  f.signal(Signal.SIGSTOP)
  expect(controlLoad(f.row.runState)).not.toBe(RunState.STOPPED)
  expect(hasWaitStopEvent(f.row.signals.outcome)).toBe(false)
  f.signal(Signal.SIGCONT)
  await f.sleep(main)
  f.signal(Signal.SIGSTOP)
  expect(controlLoad(f.row.runState)).toBe(RunState.STOPPED)
})

test("the old image's late stop does not end a sleep that has no image", async () => {
  const f = await sleepOwner(cleanup)
  await f.commit()
  await f.retire(f.first.key)
  f.stopped(f.first.key)
  f.stopped(f.first.key)
  expect(controlLoad(f.row.runState)).toBe(RunState.SLEEPING)
  f.signal(Signal.SIGSTOP)
  expect(controlLoad(f.row.runState)).toBe(RunState.STOPPED)
  f.signal(Signal.SIGCONT)
  f.write()
  expect(f.messages(Page.WAKE_REQUEST)).toHaveLength(1)
})

test("a killed sleeper is reaped on confirmation when its parent ignores SIGCHLD", async () => {
  const f = await sleepOwner(cleanup)
  const parent = directoryState(f.leader)
  setSignalDisposition(parent.signals.signalState, Signal.SIGCHLD, SignalDisposition.IGNORE)
  await f.sleep()
  f.signal(Signal.SIGKILL)
  expect(findDirectoryProcess(f.leader, f.child.pid)).toBeDefined()
  f.confirm()
  expect(f.last(Page.PROCESS_CONFIRMED)).toMatchObject({ pid: f.child.pid, autoReaped: true })
  expect(findDirectoryProcess(f.leader, f.child.pid)).toBeUndefined()
})

test("a killed sleeper's own zombie passes to PID 1, which reaps it when it ignores SIGCHLD", async () => {
  const f = await sleepOwner(cleanup)
  const zombie = reserveOwnerChild(f.child)
  releaseDirectoryStampUnit(zombie)
  const { pid, slot } = zombie
  const id = 500
  f.send({ type: Control.SIGNAL_PID, root: ROOT, pid, id, signal: Signal.SIGKILL })
  f.send({ type: Control.CONFIRM_PROCESS, root: ROOT, pid, slot, id: id + 1 })
  expect(f.last(Page.PROCESS_CONFIRMED)).toMatchObject({ pid, autoReaped: false })
  await f.sleep()
  const init = directoryState(f.leader)
  setSignalDisposition(init.signals.signalState, Signal.SIGCHLD, SignalDisposition.IGNORE)
  f.signal(Signal.SIGKILL)
  expect(findDirectoryProcess(f.leader, pid)).toBeDefined()
  f.confirm()
  expect(f.last(Page.PROCESS_CONFIRMED)).toMatchObject({ pid: f.child.pid, autoReaped: true })
  expect(f.last(Page.PROCESS_CONFIRMED).adoptedAutoReaped).toHaveLength(1)
  expect(findDirectoryProcess(f.leader, pid)).toBeUndefined()
})
