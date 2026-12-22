import { expect, test } from "bun:test"
import { EAGAIN, EBADF, EFAULT, EINTR, EIO, SUCCESS } from "../core/control/errno.js"
import { DispatchFlags } from "../core/control/signal-restart.js"
import { SLEEP_YIELD_RC, SleepWaitKind } from "../core/control/sleep.js"
import { FDFLAG_NONBLOCK } from "../core/fd-flags.js"
import { SignalDisposition, setSignalDisposition } from "../proc/signals.js"
import { TtyWait } from "../proc/tty/endpoint.js"
import { TermiosCC, TermiosLFlag, TTY_FORK_CHILD_SIGTTIN } from "../proc/tty/table.js"
import { Signal } from "../proc/types.js"
import {
  IDLE_MS,
  Mem,
  SLEEP_ID,
  SleepGuest,
  START_MS,
  TOKEN,
  UNTOUCHED,
} from "./sleep-wait-guest.js"

function withdrawnRead() {
  const h = new SleepGuest()
  h.onAdvertise = () => {
    h.parkRead()
    h.pressure()
  }
  expect(h.read()).toBe(SLEEP_YIELD_RC)
  expect(h.control.requested()).toBe(0)
  expect(h.refusals).toBe(0)
  expect(h.tokens).toEqual([TOKEN])
  expect(h.count).toBe(UNTOUCHED)
  expect(h.dispatcher.isInCriticalSection).toBe(true)
  expect(h.pending).toEqual({ kind: SleepWaitKind.READ, endpointId: 8, generation: 2, maxBytes: 4 })
  h.onAdvertise = () => {}
  return h
}

test("idle read reaches its own deadline across unrelated wakes with no pressure", () => {
  const h = new SleepGuest()
  h.onAdvertise = () => h.parkRead()
  h.onWait = (ms) => {
    expect(h.control.waitingSince()).toBe(BigInt(START_MS))
    h.now += Math.min(ms, IDLE_MS / 2)
  }
  expect(h.read()).toBe(SLEEP_YIELD_RC)
  expect(h.tokens).toEqual([0])
  expect(h.waits).toEqual([IDLE_MS, IDLE_MS / 2])
  expect(h.count).toBe(UNTOUCHED)
})

test("pressure during the initial CLAIMED waits for PARKED then withdraws without spinning", () => {
  const h = new SleepGuest()
  let claimed = 0
  h.onAdvertise = () => {
    claimed = h.claim()
    h.pressure()
  }
  h.onWait = () => {
    expect(h.control.requested()).toBe(TOKEN)
    expect(h.owner.park(claimed)).toBe(true)
  }
  expect(h.read()).toBe(SLEEP_YIELD_RC)
  expect(h.owner.isParked(claimed)).toBe(false)
  expect(h.owner.claimParked(claimed)).toBe(false)
  expect(h.tokens).toEqual([TOKEN])
  expect(h.waits).toHaveLength(1)
})

test("a cancelled pressure token leaves the original idle deadline armed", () => {
  const h = new SleepGuest()
  h.onAdvertise = () => {
    h.parkRead()
    h.pressure()
    expect(h.control.clear(TOKEN)).toBe(true)
  }
  h.onWait = (ms) => {
    h.now += ms
  }
  expect(h.read()).toBe(SLEEP_YIELD_RC)
  expect(h.waits).toEqual([IDLE_MS])
  expect(h.tokens).toEqual([0])
})

test("an owner that reclaimed PARKED wins even after the idle deadline, delivering one exact reply", () => {
  const h = new SleepGuest()
  let claimed = 0
  h.onAdvertise = () => {
    claimed = h.parkRead()
    expect(h.owner.claimParked(claimed)).toBe(true)
    h.now += IDLE_MS
    h.pressure()
  }
  h.onWait = () => h.complete(claimed, 3, [65, 66, 67])
  expect(h.read()).toBe(SUCCESS)
  expect(h.view.getUint8(Mem.FIRST)).toBe(65)
  expect(h.view.getUint16(Mem.SECOND)).toBe(0x4243)
  expect(h.count).toBe(3)
  expect(h.tokens).toEqual([])
  expect(h.control.waitingSince()).toBeUndefined()
  expect(h.frames).toHaveLength(1)
  h.lane.checkIdle()
})

test("a signal already pending at retry runs only after WAKE_PROBE scattered the bytes and count", () => {
  const h = withdrawnRead()
  h.interrupt()
  h.onWait = () => h.complete(h.claim(), 2, [80, 81])
  h.onHandler = () => {
    expect(h.count).toBe(2)
    expect(h.view.getUint8(Mem.FIRST)).toBe(80)
    expect(h.view.getUint8(Mem.SECOND)).toBe(81)
    return DispatchFlags.RAN
  }
  expect(h.read()).toBe(SUCCESS)
  expect(h.handled).toEqual([Signal.SIGINT])
  expect(h.frames).toHaveLength(2)
  expect(h.frames[1]).toMatchObject({
    wait: TtyWait.WAKE_PROBE,
    wakeRead: { sleepId: SLEEP_ID, nonblocking: false },
  })
  expect(h.dispatcher.isInCriticalSection).toBe(false)
})

test("the probe honors a live O_NONBLOCK change and does not park after EAGAIN", () => {
  const h = withdrawnRead()
  h.terminal.fdflags = FDFLAG_NONBLOCK
  h.onWait = () => h.complete(h.claim(), -EAGAIN)
  expect(h.read()).toBe(-EAGAIN)
  expect(h.frames[1]).toMatchObject({
    wait: TtyWait.WAKE_PROBE,
    wakeRead: { sleepId: SLEEP_ID, nonblocking: true },
  })
  expect(h.frames).toHaveLength(2)
  expect(h.count).toBe(UNTOUCHED)
})

test("a timed partial read reuses its owner timer across the probe and the blocking turn", () => {
  const h = withdrawnRead()
  h.termios.lflag &= ~TermiosLFlag.ICANON
  h.termios.cc[TermiosCC.VMIN] = 4
  h.termios.cc[TermiosCC.VTIME] = 5
  h.onWait = () => {
    if (h.waits.length === 1) return h.complete(h.claim(), -EAGAIN)
    expect(h.control.waitingSince()).toBeUndefined()
    expect(h.count).toBe(UNTOUCHED)
    h.complete(h.claim(), 1, [42])
  }
  expect(h.read()).toBe(SUCCESS)
  expect(h.frames[2]).toMatchObject({
    wait: TtyWait.BLOCK,
    wakeRead: { sleepId: SLEEP_ID, nonblocking: false },
  })
  expect(h.count).toBe(1)
  expect(h.hints).toBe(1)
})

test("refusal keeps one ready-first probe, then blocks normally under sustained pressure", () => {
  const h = withdrawnRead()
  h.refused = true
  h.onWait = (ms) => {
    if (h.waits.length === 1) return h.complete(h.claim(), -EAGAIN)
    expect(ms).toBe(Infinity)
    expect(h.control.request(TOKEN)).toBe(false)
    h.complete(h.claim(), -EIO)
  }
  expect(h.read()).toBe(-EIO)
  expect(h.hints).toBe(1)
  expect(h.frames[1]).toMatchObject({ wait: TtyWait.WAKE_PROBE, wakeRead: { sleepId: 0 } })
  expect(h.frames[2]).toMatchObject({ wait: TtyWait.BLOCK })
  expect(h.dispatcher.isInCriticalSection).toBe(false)
})

for (const restart of [false, true]) {
  test(`a signal after an empty probe follows SYS restart=${restart}, without a second probe`, () => {
    const h = withdrawnRead()
    h.interrupt()
    h.onHandler = () => DispatchFlags.RAN | (restart ? DispatchFlags.SA_RESTART : 0)
    h.onWait = () => h.complete(h.claim(), h.waits.length === 1 ? -EAGAIN : 0)
    expect(h.read()).toBe(restart ? SUCCESS : -EINTR)
    expect(h.frames[1]).toMatchObject({ wait: TtyWait.WAKE_PROBE })
    expect(h.frames[2]).toMatchObject({ wait: TtyWait.BLOCK })
    if (restart) expect(h.frames[3]).toMatchObject({ wait: TtyWait.BLOCK })
    expect(h.handled).toEqual([Signal.SIGINT])
    expect(h.count).toBe(restart ? 0 : UNTOUCHED)
    expect(h.control.waitingSince()).toBeUndefined()
  })
}

test("the owner fork-child SIGTTIN reply remains a signal, never a sleep sentinel", () => {
  const h = new SleepGuest()
  setSignalDisposition(h.signals.signalState, Signal.SIGTTIN, SignalDisposition.HANDLE)
  h.onWait = () => h.complete(h.claim(), TTY_FORK_CHILD_SIGTTIN)
  expect(h.read()).toBe(-EINTR)
  expect(h.handled).toEqual([Signal.SIGTTIN])
  expect(h.tokens).toEqual([])
})

test("ordinary fd_read and nonparticipating signed reads have no yield path", () => {
  for (const participating of [false, true]) {
    const h = new SleepGuest(participating)
    expect(h.rawRead(-1)).toBe(EBADF)
    expect(h.read(-1)).toBe(-EBADF)
    expect(h.read(h.fd, -1)).toBe(-EFAULT)
    h.onWait = () => h.complete(h.claim(), 0)
    expect(h.rawRead()).toBe(SUCCESS)
    if (!participating) expect(h.read()).toBe(SUCCESS)
    expect(h.hints).toBe(0)
  }
})

test("pressure after the sequence sample is seen before the client can park", () => {
  const h = new SleepGuest()
  h.onAdvertise = () => h.parkRead()
  h.onCheck = () => {
    if (h.control.waitingSince() !== undefined) h.pressure()
  }
  expect(h.read()).toBe(SLEEP_YIELD_RC)
  expect(h.waits).toEqual([])
  expect(h.tokens).toEqual([TOKEN])
})

test("a signal cancelling a parked read disarms before the handler and leaves the lane idle", () => {
  const h = new SleepGuest()
  h.onAdvertise = () => {
    h.parkRead()
    h.interrupt()
  }
  h.onHandler = () => {
    expect(h.control.waitingSince()).toBeUndefined()
    h.lane.checkIdle()
    return DispatchFlags.RAN
  }
  expect(h.read()).toBe(-EINTR)
  expect(h.handled).toEqual([Signal.SIGINT])
  expect(h.tokens).toEqual([])
  expect(h.count).toBe(UNTOUCHED)
})

test("failure after advertising releases both the lane and the wait state", () => {
  const h = new SleepGuest()
  h.onAdvertise = () => {
    h.parkRead()
    throw new Error("failed notification")
  }
  expect(() => h.read()).toThrow("failed notification")
  expect(h.control.waitingSince()).toBeUndefined()
  h.lane.checkIdle()
})
