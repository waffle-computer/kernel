import { afterEach, expect, test } from "bun:test"
import { PermitState } from "../core/control/park-lane.ts"
import { SleepWaitKind } from "../core/control/sleep.ts"
import { controlLoad } from "../proc/control.ts"
import { RunState } from "../proc/directory/admission.ts"
import { OwnerControlType as Control, OwnerPageType as Page } from "../proc/owner/message-types.ts"
import {
  changeSignalMask,
  setSignalDisposition,
  signalBit,
  SignalDisposition,
  SignalMaskHow,
} from "../proc/signals.ts"
import {
  encodeOwnerTtyAbandonRead,
  encodeOwnerTtyClose,
  encodeOwnerTtyRead,
  TtyWait,
} from "../proc/tty/endpoint.ts"
import { ProcessErrno, ProcessExitKind, Signal } from "../proc/types.ts"
import { eventually } from "./fixtures/relay-lanes.ts"
import { sleepOwner } from "./sleep-owner-fixture.ts"

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const stop of cleanup.splice(0)) await stop()
})

test("hidden main cannot consume input or close a held endpoint before its grant", async () => {
  const f = await sleepOwner(cleanup)
  const sleepId = await f.sleep()
  expect(f.held(f.first.key)).toBe(true)
  f.write()
  const { wake } = f.last(Page.WAKE_REQUEST)
  const main = f.register(wake)
  expect(main.permit()).toBe(PermitState.PENDING)
  const close = main.lane.publish(encodeOwnerTtyClose(f.wait.endpointId))
  await eventually(() => main.lane.result(close), -ProcessErrno.PERM)
  f.send({ type: Control.WAKE_READY, wake })
  expect(main.permit()).toBe(PermitState.GRANTED)
  expect(controlLoad(f.row.runState)).toBe(RunState.RUNNING)
  expect(f.messages(Page.WAKE_COMMITTED)).toHaveLength(1)
  expect(f.held(main.key)).toBe(true)
  expect(f.held(f.first.key)).toBe(false)
  const read = main.lane.publish(
    encodeOwnerTtyRead(f.wait.endpointId, 4, TtyWait.WAKE_PROBE, false, false, {
      sleepId,
      nonblocking: false,
    }),
  )
  await eventually(() => main.lane.result(read), 2)
  expect(Array.from(main.lane.reply(read))).toEqual([65, 10])
})

test("a woken program that abandons its read cannot take it up again", async () => {
  const f = await sleepOwner(cleanup)
  const sleepId = await f.sleep()
  f.write()
  const { wake } = f.last(Page.WAKE_REQUEST)
  const { lane } = f.register(wake)
  f.send({ type: Control.WAKE_READY, wake })
  const abandon = lane.publish(encodeOwnerTtyAbandonRead())
  await eventually(() => lane.result(abandon), 0)
  lane.reply(abandon)
  const retry = lane.publish(
    encodeOwnerTtyRead(f.wait.endpointId, 4, TtyWait.WAKE_PROBE, false, false, {
      sleepId,
      nonblocking: false,
    }),
  )
  await eventually(() => lane.result(retry), -ProcessErrno.BADF)
  lane.reply(retry)
  const fresh = lane.publish(encodeOwnerTtyRead(f.wait.endpointId, 4, TtyWait.NONBLOCK))
  await eventually(() => lane.result(fresh), 2)
})

test("wake epochs advance across failed attempts and subsequent sleeps of one context", async () => {
  const f = await sleepOwner(cleanup)
  const sleepId = await f.sleep()
  f.send({ type: Control.WAKE_REQUEST, sleepId })
  const first = f.last(Page.WAKE_REQUEST).wake
  const failed = f.register(first)
  f.send({ type: Control.WAKE_FAILED, wake: first })
  expect(failed.permit()).toBe(PermitState.REVOKED)
  await f.retire(failed.key)
  f.stopped(failed.key)
  expect(f.messages(Page.WAKE_REQUEST)).toHaveLength(1)
  f.send({ type: Control.WAKE_REQUEST, sleepId })
  const second = f.last(Page.WAKE_REQUEST).wake
  expect(second.wakeEpoch).toBeGreaterThan(first.wakeEpoch)
  expect(f.register(first).permit()).toBe(PermitState.REVOKED)
  const main = f.register(second)
  f.send({ type: Control.WAKE_READY, wake: first })
  expect(main.permit()).toBe(PermitState.PENDING)
  f.send({ type: Control.WAKE_READY, wake: second })
  expect(main.permit()).toBe(PermitState.GRANTED)
  f.send({ type: Control.WAKE_FAILED, wake: second })
  expect(f.messages(Page.WAKE_REJECTED)).toHaveLength(1)
  const next = await f.sleep(main)
  f.write()
  const third = f.last(Page.WAKE_REQUEST).wake
  expect(third.sleepId).toBe(next)
  expect(third.wakeEpoch).toBeGreaterThan(second.wakeEpoch)
})

test("STOP revokes a hidden permit and CONT retries only a pending wake", async () => {
  const f = await sleepOwner(cleanup)
  await f.sleep()
  f.signal(Signal.SIGSTOP)
  expect(controlLoad(f.row.runState)).toBe(RunState.STOPPED)
  f.signal(Signal.SIGCONT)
  expect(controlLoad(f.row.runState)).toBe(RunState.SLEEPING)
  expect(f.messages(Page.WAKE_REQUEST)).toHaveLength(0)
  f.write()
  const first = f.last(Page.WAKE_REQUEST).wake
  const hidden = f.register(first)
  f.signal(Signal.SIGSTOP)
  expect(hidden.permit()).toBe(PermitState.REVOKED)
  f.send({ type: Control.WAKE_READY, wake: first })
  f.signal(Signal.SIGCONT)
  expect(f.messages(Page.WAKE_COMMITTED)).toHaveLength(0)
  expect(f.messages(Page.WAKE_REQUEST)).toHaveLength(2)
  expect(f.last(Page.WAKE_REQUEST).wake.wakeEpoch).toBeGreaterThan(first.wakeEpoch)
})

test("a blocked or ignored signal stays dormant and a caught unblocked signal wakes once", async () => {
  const f = await sleepOwner(cleanup)
  const state = f.row.signals.signalState
  setSignalDisposition(state, Signal.SIGUSR1, SignalDisposition.HANDLE)
  setSignalDisposition(state, Signal.SIGUSR2, SignalDisposition.IGNORE)
  changeSignalMask(state, SignalMaskHow.BLOCK, signalBit(Signal.SIGUSR1))
  setSignalDisposition(state, Signal.SIGINT, SignalDisposition.HANDLE)
  await f.sleep()
  f.signal(Signal.SIGUSR1)
  f.signal(Signal.SIGUSR2)
  expect(f.messages(Page.WAKE_REQUEST)).toHaveLength(0)
  f.signal(Signal.SIGINT)
  expect(f.messages(Page.WAKE_REQUEST)).toHaveLength(1)
})

for (const signal of [Signal.SIGKILL, Signal.SIGTERM]) {
  test(`fatal signal ${signal} selects the dormant outcome without granting a Worker`, async () => {
    const f = await sleepOwner(cleanup)
    await f.sleep()
    f.signal(signal)
    expect(f.messages(Page.WAKE_REQUEST)).toHaveLength(0)
    expect(f.last(Page.SLEEP_TERMINATED).outcome).toEqual({
      kind: ProcessExitKind.SIGNALED,
      code: signal,
      status: 128 + signal,
    })
    expect(f.messages(Page.PROCESS_CONFIRMED)).toHaveLength(0)
    f.confirm()
    expect(f.messages(Page.PROCESS_CONFIRMED)).toHaveLength(1)
  })
}

test("a poll wake keeps the exact original mask through hidden adoption", async () => {
  const f = await sleepOwner(cleanup)
  const wait = { kind: SleepWaitKind.POLL, endpoints: [f.wait], previousMask: 1n << 53n } as const
  await f.commit(f.first, wait)
  await f.retire(f.first.key)
  f.stopped(f.first.key)
  f.write()
  const { wake, wait: received } = f.last(Page.WAKE_REQUEST)
  expect(received).toMatchObject({ kind: SleepWaitKind.POLL, previousMask: wait.previousMask })
  const main = f.register(wake)
  f.send({ type: Control.WAKE_READY, wake })
  expect(main.permit()).toBe(PermitState.GRANTED)
})
