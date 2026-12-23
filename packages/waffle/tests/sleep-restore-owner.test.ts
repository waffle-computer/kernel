import { afterEach, expect, test } from "bun:test"
import { EAGAIN } from "../core/control/errno.ts"
import { PermitState } from "../core/control/park-lane.ts"
import { controlLoad } from "../proc/control.ts"
import { RunState } from "../proc/directory/admission.ts"
import { encodeSleepReserve } from "../proc/owner/continuation/sleep-codec.ts"
import { OwnerControlType as Control, OwnerPageType as Page } from "../proc/owner/message-types.ts"
import { decodeTtyEndpointReply, encodeOwnerTtyOpenpt } from "../proc/tty/endpoint.ts"
import { eventually } from "./fixtures/relay-lanes.ts"
import { sleepOwner } from "./sleep-owner-fixture.ts"

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const stop of cleanup.splice(0)) await stop()
})

/** The fixture's root and filesystem context, and a request id it never reaches. */
const ROOT = 1
const CONTEXT = 30
const LATE_ID = 10_000

type Owner = Awaited<ReturnType<typeof sleepOwner>>

/** One refused attempt, then the page's retry with its own hidden main. */
async function secondAttempt(f: Owner) {
  const sleepId = await f.sleep()
  f.send({ type: Control.WAKE_REQUEST, sleepId })
  const first = f.last(Page.WAKE_REQUEST).wake
  const failed = f.register(first)
  f.send({ type: Control.WAKE_FAILED, wake: first })
  await f.retire(failed.key)
  f.stopped(failed.key)
  f.send({ type: Control.WAKE_REQUEST, sleepId })
  const second = f.last(Page.WAKE_REQUEST).wake
  return { sleepId, first, failed, second, main: f.register(second) }
}

test("a late failure of the first attempt cannot reject the second", async () => {
  const f = await sleepOwner(cleanup)
  const { first, second, main } = await secondAttempt(f)
  f.send({ type: Control.WAKE_FAILED, wake: first })
  expect(main.permit()).toBe(PermitState.PENDING)
  expect(f.messages(Page.WAKE_REJECTED).map(({ wake }) => wake)).toEqual([first])
  f.send({ type: Control.WAKE_READY, wake: second })
  expect(main.permit()).toBe(PermitState.GRANTED)
  expect(f.messages(Page.WAKE_COMMITTED).map(({ wake }) => wake)).toEqual([second])
})

test("a refused attempt is rejected once and leaves every hold with the sleeper", async () => {
  const f = await sleepOwner(cleanup)
  const sleepId = await f.sleep()
  f.send({ type: Control.WAKE_REQUEST, sleepId })
  const { wake } = f.last(Page.WAKE_REQUEST)
  const failed = f.register(wake)
  f.send({ type: Control.WAKE_FAILED, wake })
  f.send({ type: Control.WAKE_FAILED, wake })
  await f.retire(failed.key)
  f.stopped(failed.key)
  expect(f.messages(Page.WAKE_REJECTED)).toHaveLength(1)
  expect(f.held(f.first.key)).toBe(true)
  expect(f.held(failed.key)).toBe(false)
  expect(controlLoad(f.row.runState)).toBe(RunState.SLEEPING)
  // The page still names the sleeping epoch by its filesystem context.
  f.releaseHold()
  expect(f.held(f.first.key)).toBe(false)
})

test("a late close of another terminal reaches the sleeper and stays closed after adoption", async () => {
  const f = await sleepOwner(cleanup)
  const { lane } = f.first
  const opened = lane.publish(encodeOwnerTtyOpenpt(0))
  await eventually(() => lane.result(opened), 0)
  const { endpointId } = decodeTtyEndpointReply(lane.reply(opened))
  const { second, main } = await secondAttempt(f)
  const held = (imageKey: number) => {
    f.send({ type: Control.TTY_RETAIN_TRANSFER, root: ROOT, id: LATE_ID, imageKey, endpointId })
    return f.last(Page.TTY_TRANSFER_RETAINED).ok
  }
  expect(held(f.first.key)).toBe(true)
  // The filesystem kernel names the process by context, before the replacement holds anything.
  f.send({ type: Control.TTY_RELEASE_HOLD, contextKey: CONTEXT, endpointId })
  expect(held(f.first.key)).toBe(false)
  f.send({ type: Control.WAKE_READY, wake: second })
  expect(main.permit()).toBe(PermitState.GRANTED)
  expect(held(main.key)).toBe(false)
  expect(f.held(main.key)).toBe(true)
  expect(f.held(f.first.key)).toBe(false)
})

test("exposure during the filesystem preflight refuses before the page joins", async () => {
  const f = await sleepOwner(cleanup)
  const { lane } = f.first
  const exposed = Promise.withResolvers<number>()
  const arm = f.deadlines.add.bind(f.deadlines)
  // The owner arms its deadline, then waits for the filesystem in the same turn.
  f.deadlines.add = (expire) => {
    queueMicrotask(() => {
      exposed.resolve(f.messages(Page.SLEEP_BEGIN).length)
      f.send({ type: Control.SLEEP_DISABLE })
    })
    return arm(expire)
  }
  const id = lane.publish(encodeSleepReserve(f.wait))
  expect(await exposed.promise).toBe(0)
  await eventually(() => lane.result(id), -EAGAIN)
  const next = lane.publish(encodeSleepReserve(f.wait))
  await eventually(() => lane.result(next), -EAGAIN)
  expect(f.messages(Page.SLEEP_BEGIN)).toHaveLength(0)
  expect(f.messages(Page.SLEEP_ABORTED)).toHaveLength(0)
  expect(f.deadlines.size).toBe(0)
  expect(controlLoad(f.row.runState)).toBe(RunState.RUNNING)
})

test("exposure before the page acknowledges closes the attempt and ignores the late ack", async () => {
  const f = await sleepOwner(cleanup)
  const { lane, attemptId, joinKey, ack, stored } = await f.begin()
  f.send({ type: Control.SLEEP_DISABLE })
  expect(lane.result(attemptId)).toBe(-EAGAIN)
  expect(f.messages(Page.SLEEP_ABORTED).map((message) => message.joinKey)).toEqual([joinKey])
  ack()
  stored()
  expect(lane.result(attemptId)).toBe(-EAGAIN)
  expect(f.messages(Page.SLEEP_COMMITTED)).toHaveLength(0)
  expect(f.held(f.first.key)).toBe(true)
  expect(controlLoad(f.row.runState)).toBe(RunState.RUNNING)
})
