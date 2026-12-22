import { expect, test } from "bun:test"
import { EFAULT, EINTR, EINVAL, ENOMEM, SUCCESS } from "../core/control/errno.js"
import { DispatchFlags } from "../core/control/signal-restart.js"
import { SLEEP_YIELD_RC, SleepWaitKind } from "../core/control/sleep.js"
import {
  CLOCK_MONOTONIC,
  EVENTTYPE_FD_RDHUP,
  EVENTTYPE_FD_READ,
  EVENTTYPE_FD_STATE,
  EVENTTYPE_FD_WRITE,
} from "../core/wasi/constants.js"
import { EVENTTYPE_CLOCK, SubscriptionClock, SubscriptionRecord } from "../core/wasi/poll-layout.js"
import { runMaskedPoll } from "../proc/abi/ppoll.js"
import { FORK_LANDING_PENDING } from "../proc/abi/temporary-mask.js"
import { changeSignalMask, signalBit, SignalMaskHow } from "../proc/signals.js"
import { Signal } from "../proc/types.js"
import { IDLE_MS, Mem, SleepGuest, START_MS, TOKEN, UNTOUCHED } from "./sleep-wait-guest.js"

const MASK = signalBit(Signal.SIGINT)

function withdrawnPoll(previous = MASK, temporary = 0n) {
  const h = new SleepGuest()
  changeSignalMask(h.signals.signalState, SignalMaskHow.SETMASK, previous, h.signals.interrupt)
  h.view.setBigUint64(Mem.MASK, temporary, true)
  h.onAdvertise = () => h.pressure()
  expect(h.poll(Mem.MASK)).toBe(SLEEP_YIELD_RC)
  expect(h.masks).toEqual([temporary])
  expect(h.mask).toBe(temporary)
  expect(h.tokens).toEqual([TOKEN])
  expect(h.pending).toEqual({
    kind: SleepWaitKind.POLL,
    endpoints: [{ endpointId: 8, generation: 2 }],
    previousMask: previous,
  })
  expect(h.count).toBe(UNTOUCHED)
  expect(h.dispatcher.isInCriticalSection).toBe(true)
  h.onAdvertise = () => {}
  return h
}

test("idle poll limits every park and can sleep again after a spurious wake", () => {
  const h = new SleepGuest()
  h.onWait = (ms) => {
    expect(h.control.waitingSince()).toBe(BigInt(START_MS))
    h.now += ms
  }
  expect(h.poll()).toBe(SLEEP_YIELD_RC)
  expect(h.waits).toEqual([IDLE_MS])
  expect(h.tokens).toEqual([0])
  h.onAdvertise = () => h.pressure()
  expect(h.poll()).toBe(SLEEP_YIELD_RC)
  expect(h.tokens).toEqual([0, TOKEN])
  expect(h.count).toBe(UNTOUCHED)
  h.publish(true)
  expect(h.poll()).toBe(SUCCESS)
  expect(h.count).toBe(1)
  expect(h.masks).toEqual([])
})

test("rechecking readiness after advertising preserves an event arriving with pressure", () => {
  const h = new SleepGuest()
  h.onAdvertise = () => {
    h.pressure()
    h.publish(true)
  }
  expect(h.poll()).toBe(SUCCESS)
  expect(h.count).toBe(1)
  expect(h.tokens).toEqual([])
  expect(h.control.waitingSince()).toBeUndefined()
})

test("a blocked signal stays pending across refusal and runs once the caller mask returns", () => {
  const h = withdrawnPoll(0n, MASK)
  h.refused = true
  h.interrupt()
  h.onWait = (ms) => {
    expect(ms).toBe(Infinity)
    expect(h.control.request(TOKEN)).toBe(false)
    expect(h.mask).toBe(MASK)
    expect(h.handled).toEqual([])
    h.publish(true)
  }
  h.onHandler = () => {
    expect(h.count).toBe(1)
    expect(h.mask).toBe(0n)
    return DispatchFlags.RAN
  }
  expect(h.poll(Mem.MASK)).toBe(SUCCESS)
  expect(h.handled).toEqual([Signal.SIGINT])
  expect(h.masks).toEqual([MASK, 0n])
  expect(h.hints).toBe(1)
})

for (const restart of [false, true]) {
  test(`an unmasked signal on retry ends ppoll even with SA_RESTART=${restart}`, () => {
    const h = withdrawnPoll()
    h.interrupt()
    h.onHandler = () => {
      expect(h.mask).toBe(0n)
      expect(h.pending).toBeUndefined()
      return DispatchFlags.RAN | (restart ? DispatchFlags.SA_RESTART : 0)
    }
    expect(h.poll(Mem.MASK)).toBe(-EINTR)
    expect(h.masks).toEqual([0n, MASK])
    expect(h.handled).toEqual([Signal.SIGINT])
    expect(h.mask).toBe(MASK)
    expect(h.count).toBe(UNTOUCHED)
    expect(h.dispatcher.isInCriticalSection).toBe(false)
  })
}

test("ready wins over a signal that only the temporary mask unblocks", () => {
  const h = withdrawnPoll()
  h.interrupt()
  h.publish(true)
  expect(h.poll(Mem.MASK)).toBe(SUCCESS)
  expect(h.count).toBe(1)
  expect(h.handled).toEqual([])
  expect(h.masks).toEqual([0n, MASK])
})

test("siglongjmp from a retry handler leaves the temporary mask and no critical section", () => {
  const h = withdrawnPoll()
  h.interrupt()
  const escape = new WebAssembly.Exception(new WebAssembly.Tag({ parameters: [] }), [])
  h.onHandler = () => {
    throw escape
  }
  let caught: unknown
  try {
    h.poll(Mem.MASK)
  } catch (error) {
    caught = error
  }
  expect(caught).toBe(escape)
  expect(h.masks).toEqual([0n])
  expect(h.mask).toBe(0n)
  expect(h.pending).toBeUndefined()
  expect(h.dispatcher.isInCriticalSection).toBe(false)
})

test("signal delivery can request a Phase 1 fork landing through sleep_ppoll", () => {
  const h = withdrawnPoll()
  h.interrupt()
  h.onHandler = () => {
    h.abi.markLandingPending()
    return DispatchFlags.RAN
  }
  expect(h.poll(Mem.MASK)).toBe(FORK_LANDING_PENDING)
  expect(h.masks).toEqual([0n])
  expect(h.count).toBe(UNTOUCHED)
})

test("every retry validation error restores the caller mask before returning", () => {
  for (const [mask, count, out, errno] of [
    [Mem.MASK, 0, Mem.EVENTS, EINVAL],
    [-1, 1, Mem.EVENTS, EFAULT],
    [Mem.MASK, 1, -1, EFAULT],
  ] as const) {
    const h = withdrawnPoll()
    expect(h.poll(mask, count, out)).toBe(-errno)
    expect(h.mask).toBe(MASK)
    expect(h.masks).toEqual([0n, MASK])
    expect(h.pending).toBeUndefined()
    expect(h.dispatcher.isInCriticalSection).toBe(false)
  }
})

test("a call in a critical section, nested handler or inner continuation never advertises", () => {
  const h = new SleepGuest()
  h.onWait = () => h.publish(true)
  h.dispatcher.enterCritical()
  expect(h.poll()).toBe(SUCCESS)
  h.dispatcher.exitCritical()
  h.publish(false)
  h.outermost = false
  expect(h.poll()).toBe(SUCCESS)
  h.outermost = true
  h.publish(false)
  h.onHandler = () => {
    expect(h.dispatcher.dispatching).toBe(true)
    expect(h.dispatcher.isInCriticalSection).toBe(false)
    expect(h.poll()).toBe(SUCCESS)
    return DispatchFlags.RAN
  }
  h.interrupt()
  h.dispatcher.dispatchPendingSignals()
  expect(h.hints).toBe(0)
  expect(h.waits).toEqual([Infinity, Infinity, Infinity])
})

test("CLOCK and non-read interests stay on the ordinary path, including mixed polls", () => {
  for (const type of [
    EVENTTYPE_CLOCK,
    EVENTTYPE_FD_WRITE,
    EVENTTYPE_FD_STATE,
    EVENTTYPE_FD_RDHUP,
  ]) {
    const h = new SleepGuest()
    h.subscription(type, 1)
    if (type === EVENTTYPE_CLOCK) {
      const clock = Mem.SUBS + SubscriptionRecord.Bytes
      h.view.setUint32(clock + SubscriptionClock.Id, CLOCK_MONOTONIC, true)
      h.view.setBigUint64(clock + SubscriptionClock.Timeout, 60_000_000_000n, true)
    }
    h.onWait = () => h.publish(type !== EVENTTYPE_FD_WRITE, true)
    expect(h.poll(0, 2)).toBe(SUCCESS)
    expect(h.count).toBe(1)
    expect(h.hints).toBe(0)
  }
})

test("ordinary WASI poll, runtime_proc.ppoll and non-PTY subscriptions never yield", () => {
  const h = new SleepGuest()
  h.onWait = () => h.publish(true)
  expect(h.rawPoll()).toBe(SUCCESS)
  h.publish(false)
  expect(h.ppoll()).toBe(SUCCESS)
  h.subscription(EVENTTYPE_FD_READ, 0, 0)
  expect(h.poll()).toBe(SUCCESS)
  expect(h.hints).toBe(0)
})

test("a host allocation error preparing retry records restores the installed mask", () => {
  const h = withdrawnPoll()
  const retry = h.retry()?.wait
  if (retry?.kind !== SleepWaitKind.POLL) throw new Error("expected poll retry")
  const memory = {
    ...h.wasi.state.memory,
    view(): never {
      throw new RangeError("Array buffer allocation failed")
    },
  }
  const rc = runMaskedPoll(
    { ...h.wasi.state, memory },
    h.abi.signalBackend,
    Mem.SUBS,
    Mem.EVENTS,
    1,
    Mem.COUNT,
    Mem.MASK,
    { retry, deadline: undefined },
  )
  expect(rc).toBe(-ENOMEM)
  expect(h.mask).toBe(MASK)
  expect(h.masks).toEqual([0n, MASK])
  expect(h.count).toBe(UNTOUCHED)
})
