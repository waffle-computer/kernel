import { afterEach, describe, expect, test } from "bun:test"
import { controlLoad } from "../proc/control.js"
import { directoryState } from "../proc/directory.js"
import { serveGuestKillPid } from "../proc/owner/signals.js"
import { serveGuestSignalDisposition, serveGuestSignalMask } from "../proc/owner/stop.js"
import { ProcessSet } from "../proc/owner/thread-signals/store.ts"
import { SiCode, TimerClock, TimerNotify } from "../proc/owner/timer-codec.js"
import {
  pendingSignalBits,
  PendingSource,
  takeMaskedPendingSignalWithInfo,
  takeSignalWithInfo,
  QueuedValueAction,
  SIGNAL_PENDING,
  SIGNAL_QUEUED_PENDING,
  signalBit,
  SignalDisposition,
  SignalMaskHow,
} from "../proc/signals.js"
import { Signal } from "../proc/types.js"
import { installOwnerTimers, makeS2a2OwnerEnv } from "./fixtures/s2a2-harness.ts"

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const run of cleanups.splice(0)) run()
})

const SIGNAL = Signal.SIGUSR1
const SECONDARY_KEY = 7
const TIMER_NS = 1_000_000

/** A process that blocks `SIGNAL`, and a clock that fires its timers on demand. */
function blockedProcess() {
  const env = makeS2a2OwnerEnv()
  const due = new Map<number, () => void>()
  let handles = 0
  let now = 0n
  const { timers, pending } = installOwnerTimers(
    env.image,
    {},
    {
      nowNs: () => now,
      setTimer: (run) => {
        due.set(++handles, run)
        return handles as unknown as ReturnType<typeof setTimeout>
      },
      clearTimer: (handle) => due.delete(handle as unknown as number),
    },
  )
  cleanups.push(() => timers.dispose())
  const row = directoryState(env.image.handle)
  const { pid } = row.processIdentity
  const sent = (code: typeof SiCode.SI_QUEUE | typeof SiCode.SI_TKILL, value = 0) => ({
    code,
    pid,
    uid: 0,
    value,
  })
  const mask = (how: number) => serveGuestSignalMask(env.image, how, signalBit(SIGNAL))
  mask(SignalMaskHow.BLOCK)
  return {
    pending,
    row,
    wait: () =>
      takeMaskedPendingSignalWithInfo(
        row.signals.signalState,
        signalBit(SIGNAL),
        row.signals.interrupt,
        undefined,
        true,
      ),
    handler: () =>
      takeSignalWithInfo(row.signals.signalState, row.signals.interrupt, undefined, true),
    hint: () => controlLoad(row.signals.interrupt, 0),
    sendMain: () => pending.publishValue(row, ProcessSet.MAIN, SIGNAL, sent(SiCode.SI_TKILL)),
    sendProcess: (value: number) =>
      pending.publishValue(row, ProcessSet.SHARED, SIGNAL, sent(SiCode.SI_QUEUE, value)),
    kill: () => serveGuestKillPid(env.image, env.image.handle.pid, SIGNAL),
    dispose: (mode: number) => serveGuestSignalDisposition(env.image, SIGNAL, mode),
    mask,
    /** Arm a new timer and let it expire. */
    expireTimer(value: number) {
      const id = timers.timerCreate(pid, TimerClock.MONOTONIC, TimerNotify.SIGNAL, SIGNAL, value, 0)
      const interval = { intervalSec: 0n, intervalNsec: 0 }
      timers.timerSettime(pid, id, 0, { ...interval, valueSec: 0n, valueNsec: TIMER_NS })
      now += BigInt(TIMER_NS)
      const callbacks = Array.from(due.values())
      due.clear()
      for (const run of callbacks) run()
      return id
    },
    cell: () => controlLoad(row.signals.signalState, SIGNAL),
    queuedBit: () => (controlLoad(row.signals.signalState, SIGNAL) & SIGNAL_QUEUED_PENDING) !== 0,
  }
}

describe("the main thread's pending set and the process's", () => {
  test("keep one delivery each, and main takes its own first", () => {
    const f = blockedProcess()
    expect(f.sendProcess(1)).toBe(QueuedValueAction.BLOCKED)
    expect(f.sendMain()).toBe(QueuedValueAction.BLOCKED)
    expect(f.sendProcess(2)).toBe(QueuedValueAction.PENDING)
    expect(f.sendMain()).toBe(QueuedValueAction.PENDING)
    expect(f.pending.claim(f.row, SIGNAL)).toBeNull()
    expect(f.pending.claim(f.row, SIGNAL, true)).toMatchObject({ code: SiCode.SI_TKILL })
    expect(f.queuedBit()).toBe(true)
    expect(f.pending.claim(f.row, SIGNAL, true)).toMatchObject({ value: 1 })
    expect(f.queuedBit()).toBe(false)
    expect(f.pending.activeProcessCount).toBe(0)
  })

  test("a secondary takes the process's and leaves main's visible", () => {
    const f = blockedProcess()
    f.sendMain()
    f.sendProcess(1)
    expect(f.pending.sharedPending(f.row.processIdentity.pid)).toBe(signalBit(SIGNAL))
    expect(f.pending.claimShared(f.row, SIGNAL)).toMatchObject({ value: 1 })
    expect(f.pending.claimShared(f.row, SIGNAL)).toBeNull()
    expect(f.pending.sharedPending(f.row.processIdentity.pid)).toBe(0n)
    expect(pendingSignalBits(f.row.signals.signalState)).toBe(signalBit(SIGNAL))
    expect(f.pending.claim(f.row, SIGNAL, true)).toMatchObject({ code: SiCode.SI_TKILL })
  })

  test("another thread's exec drops main's and keeps the process's", () => {
    const f = blockedProcess()
    f.sendMain()
    f.pending.adoptExecThread(f.row, SECONDARY_KEY)
    expect(f.queuedBit()).toBe(false)
    f.sendMain()
    f.sendProcess(1)
    f.pending.adoptExecThread(f.row, SECONDARY_KEY)
    expect(f.queuedBit()).toBe(true)
    expect(f.pending.claim(f.row, SIGNAL, true)).toMatchObject({ value: 1 })
  })

  test("an exec keeps sent signals without their siginfo and drops timers'", () => {
    const f = blockedProcess()
    f.expireTimer(7)
    f.pending.demoteForExec(f.row)
    expect(f.cell() & (SIGNAL_PENDING | SIGNAL_QUEUED_PENDING)).toBe(0)
    f.sendMain()
    f.expireTimer(8)
    f.pending.demoteForExec(f.row)
    expect(f.cell() & (SIGNAL_PENDING | SIGNAL_QUEUED_PENDING)).toBe(SIGNAL_QUEUED_PENDING)
    expect(f.pending.mainPending(f.row.processIdentity.pid)).toBe(signalBit(SIGNAL))
    expect(f.pending.claim(f.row, SIGNAL, true)).toEqual({
      code: SiCode.SI_USER,
      pid: 0,
      uid: 0,
      value: 0,
    })
    expect(f.pending.claim(f.row, SIGNAL, true)).toBeNull()
    expect(f.pending.activeProcessCount).toBe(0)
  })

  test("after exec a wait takes the private signal before the shared one of the same number", () => {
    const f = blockedProcess()
    const { pid } = f.row.processIdentity
    f.sendMain()
    f.sendProcess(1)
    f.expireTimer(7)
    f.pending.demoteForExec(f.row)
    expect(f.pending.mainPending(pid)).toBe(signalBit(SIGNAL))
    expect(f.pending.sharedPending(pid)).toBe(0n)
    expect(f.wait()).toMatchObject({ signal: SIGNAL, source: PendingSource.QUEUED })
    expect(f.cell() & SIGNAL_PENDING).toBe(SIGNAL_PENDING)
    expect(f.pending.claim(f.row, SIGNAL, true)).toEqual({
      code: SiCode.SI_USER,
      pid: 0,
      uid: 0,
      value: 0,
    })
    expect(f.pending.mainPending(pid)).toBe(0n)
    expect(f.queuedBit()).toBe(false)
    expect(f.wait()).toMatchObject({ signal: SIGNAL, source: PendingSource.STANDARD })
    expect(f.cell() & (SIGNAL_PENDING | SIGNAL_QUEUED_PENDING)).toBe(0)
    expect(f.pending.activeProcessCount).toBe(0)
  })

  test("a value for the process merges into an earlier kill, and one for main does not", () => {
    const f = blockedProcess()
    f.kill()
    expect(f.sendProcess(1)).toBe(QueuedValueAction.PENDING)
    expect(f.queuedBit()).toBe(false)
    expect(f.sendMain()).toBe(QueuedValueAction.BLOCKED)
    expect(f.queuedBit()).toBe(true)
  })
})

describe("a change that discards a signal", () => {
  const discards = [
    {
      name: "ignoring it while it is blocked",
      apply: (f: ReturnType<typeof blockedProcess>) => f.dispose(SignalDisposition.IGNORE),
    },
    {
      name: "unblocking it while it is ignored",
      apply: (f: ReturnType<typeof blockedProcess>) => f.mask(SignalMaskHow.UNBLOCK),
    },
  ]
  test.each(discards)("$name empties both sets", ({ apply }) => {
    const f = blockedProcess()
    f.dispose(SignalDisposition.IGNORE)
    f.sendMain()
    f.sendProcess(1)
    f.expireTimer(7)
    apply(f)
    expect(f.queuedBit()).toBe(false)
    expect(f.pending.activeProcessCount).toBe(0)
  })

  test("unblocking a caught signal keeps both", () => {
    const f = blockedProcess()
    f.dispose(SignalDisposition.HANDLE)
    f.sendMain()
    f.sendProcess(1)
    f.mask(SignalMaskHow.UNBLOCK)
    expect(f.pending.claim(f.row, SIGNAL)).toMatchObject({ code: SiCode.SI_TKILL })
    expect(f.pending.claim(f.row, SIGNAL)).toMatchObject({ value: 1 })
    expect(f.pending.claim(f.row, SIGNAL)).toBeNull()
  })
})

test("a timer's expiry joins the process's set beside a value and other timers", () => {
  const f = blockedProcess()
  f.sendProcess(1)
  const first = f.expireTimer(7)
  const second = f.expireTimer(8)
  expect(f.pending.claim(f.row, SIGNAL, true)).toMatchObject({ value: 1 })
  expect(f.pending.claimShared(f.row, SIGNAL)).toMatchObject({ timerId: first, sivalLo: 7 })
  expect(f.pending.claim(f.row, SIGNAL, true)).toMatchObject({ timerId: second, sivalLo: 8 })
  expect(f.queuedBit()).toBe(false)
})

test("a main wait takes private, standard and timer deliveries in order", () => {
  const f = blockedProcess()
  f.sendMain()
  const first = f.expireTimer(7)
  f.kill()
  const second = f.expireTimer(8)
  for (const expected of [
    { code: SiCode.SI_TKILL },
    { code: SiCode.SI_USER },
    { code: SiCode.SI_TIMER, timerId: first, sivalLo: 7 },
    { code: SiCode.SI_TIMER, timerId: second, sivalLo: 8 },
  ]) {
    expect(f.wait()).toMatchObject({ signal: SIGNAL, source: PendingSource.QUEUED })
    expect(f.pending.claim(f.row, SIGNAL, true)).toMatchObject(expected)
  }
  expect(f.wait().signal).toBe(0)
  expect(f.pending.activeProcessCount).toBe(0)
})

test("owner rechecks a main handler's mask before taking either colliding delivery", () => {
  const f = blockedProcess()
  f.dispose(SignalDisposition.HANDLE)
  f.sendMain()
  f.kill()
  const timerId = f.expireTimer(7)
  f.mask(SignalMaskHow.UNBLOCK)
  for (const expected of [
    { code: SiCode.SI_TKILL },
    { code: SiCode.SI_USER },
    { code: SiCode.SI_TIMER, timerId },
  ]) {
    expect(f.hint()).toBe(SIGNAL)
    expect(f.handler()).toMatchObject({ signal: SIGNAL, source: PendingSource.QUEUED })
    f.mask(SignalMaskHow.BLOCK)
    expect(f.pending.claim(f.row, SIGNAL)).toBeNull()
    f.mask(SignalMaskHow.UNBLOCK)
    expect(f.pending.claim(f.row, SIGNAL)).toMatchObject(expected)
  }
  expect(f.hint()).toBe(0)
  expect(f.handler().signal).toBe(0)
})
