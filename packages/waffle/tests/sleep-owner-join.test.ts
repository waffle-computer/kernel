import { OwnerLaneView } from "../proc/owner/lane.ts"
import { afterEach, expect, test } from "bun:test"
import { EAGAIN } from "../core/control/errno.ts"
import { SleepWaitKind } from "../core/control/sleep.ts"
import { controlLoad } from "../proc/control.ts"
import { RunState } from "../proc/directory/admission.ts"
import { OwnerControlType as Control, OwnerPageType as Page } from "../proc/owner/message-types.ts"
import { decodeOwnerRequestFrame, OwnerRequestKind } from "../proc/owner/request-codec.ts"
import { encodeSleepReserve, writeSleepFinish } from "../proc/owner/continuation/sleep-codec.ts"
import { Signal } from "../proc/types.ts"
import { eventually } from "./fixtures/relay-lanes.ts"
import { sleepOwner } from "./sleep-owner-fixture.ts"

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const stop of cleanup.splice(0)) await stop()
})

test("sleep frames use distinct lane operations and bound endpoint counts and scratch length", () => {
  const kinds = Object.values(OwnerRequestKind)
  expect(new Set(kinds).size).toBe(kinds.length)
  const endpoint = { endpointId: 7, generation: 2 }
  const wait = {
    kind: SleepWaitKind.POLL,
    endpoints: [endpoint, endpoint],
    previousMask: 1n << 63n,
  }
  const bytes = encodeSleepReserve(wait)
  expect(decodeOwnerRequestFrame(bytes)).toEqual({ kind: OwnerRequestKind.SLEEP_RESERVE, wait })
  expect(() => decodeOwnerRequestFrame(bytes, bytes.length - 1)).toThrow()
  expect(() => decodeOwnerRequestFrame(encodeSleepReserve({ ...wait, endpoints: [] }))).toThrow()
  const scratch = new Uint8Array(24)
  const length = writeSleepFinish(scratch, new DataView(scratch.buffer), 3, EAGAIN, 7)
  expect(decodeOwnerRequestFrame(scratch, length)).toEqual({
    kind: OwnerRequestKind.SLEEP_FINISH,
    attemptId: 3,
    errno: EAGAIN,
    threadCpuMicros: 7,
  })
  expect(() => decodeOwnerRequestFrame(scratch)).toThrow()
})

test("VFS rejects a missing context before the page joins", async () => {
  const f = await sleepOwner(cleanup, false)
  const lane = f.first.lane
  const id = lane.publish(encodeSleepReserve(f.wait))
  await eventually(() => lane.result(id), -EAGAIN)
})
test("only the matching page ack admits capture and a premature receipt cannot finish it", async () => {
  const f = await sleepOwner(cleanup)
  const { lane, attemptId, ack, stored, finish, joinKey } = await f.begin()
  f.send({ type: Control.SLEEP_BEGIN_ACK, joinKey: { ...joinKey, pid: joinKey.pid + 1 }, ok: true })
  stored()
  expect(lane.result(attemptId)).toBeUndefined()
  ack()
  lane.reserveFinish(attemptId)
  const id = finish()
  const view = new OwnerLaneView(lane.area)
  await eventually(() => view.pending(), undefined)
  expect(lane.result(id)).toBeUndefined()
  f.send({
    type: Control.SLEEP_CAPTURE_STORED,
    joinKey: { ...joinKey, generation: joinKey.generation + 1 },
  })
  expect(lane.result(id)).toBeUndefined()
  stored()
  await eventually(() => lane.result(id), 0)
  stored()
  expect(f.messages(Page.SLEEP_COMMITTED)).toHaveLength(1)
  expect(f.deadlines.size).toBe(0)
  expect(controlLoad(f.row.runState)).toBe(RunState.SLEEPING)
})

test("a receipt may precede finish and input before teardown requests one immediate wake", async () => {
  const f = await sleepOwner(cleanup)
  const { sleepId } = await f.commit()
  f.write()
  f.write()
  expect(f.messages(Page.WAKE_REQUEST)).toHaveLength(1)
  expect(f.last(Page.WAKE_REQUEST).wake.sleepId).toBe(sleepId)
})

test("a refusal, then input during registration, both prevent unwind", async () => {
  const f = await sleepOwner(cleanup)
  const first = await f.begin()
  first.ack(false)
  expect(first.lane.result(first.attemptId)).toBe(-EAGAIN)
  const second = await f.begin()
  f.write()
  second.ack()
  expect(second.lane.result(second.attemptId)).toBe(-EAGAIN)
  expect(f.last(Page.SLEEP_ABORTED).joinKey).toEqual(second.joinKey)
})

test("a late finish observes the bounded refusal and cannot poison its successor", async () => {
  const f = await sleepOwner(cleanup)
  const a = await f.reserve()
  f.send({ type: Control.SLEEP_ABORT, joinKey: a.joinKey })
  a.stored()
  const id = a.finish()
  await eventually(() => a.lane.result(id), -EAGAIN)
  const b = await f.reserve()
  a.stored()
  const error = b.finish(EAGAIN)
  await eventually(() => b.lane.result(error), -EAGAIN)
  expect(f.messages(Page.SLEEP_ABORTED)).toHaveLength(2)
  expect(f.messages(Page.SLEEP_COMMITTED)).toHaveLength(0)
  await f.sleep()
})
test("stop then continue during capture invalidates the attempt even before a late finish", async () => {
  const f = await sleepOwner(cleanup)
  const a = await f.reserve()
  f.signal(Signal.SIGSTOP)
  f.signal(Signal.SIGCONT)
  a.stored()
  const id = a.finish()
  await eventually(() => a.lane.result(id), -EAGAIN)
  expect(f.messages(Page.SLEEP_COMMITTED)).toHaveLength(0)
})
test("exposure cancels admitted capture and forbids new attempts", async () => {
  const f = await sleepOwner(cleanup)
  const a = await f.reserve()
  f.send({ type: Control.SLEEP_DISABLE })
  const id = a.finish()
  await eventually(() => a.lane.result(id), -EAGAIN)
  const next = a.lane.publish(encodeSleepReserve(f.wait))
  await eventually(() => a.lane.result(next), -EAGAIN)
  expect(f.messages(Page.SLEEP_BEGIN)).toHaveLength(1)
})
test("deadline releases a waiting finish without a page receipt", async () => {
  const f = await sleepOwner(cleanup)
  const a = await f.reserve()
  const id = a.finish()
  const view = new OwnerLaneView(a.lane.area)
  await eventually(() => view.pending(), undefined)
  for (const expire of f.deadlines) expire()
  await eventually(() => a.lane.result(id), -EAGAIN)
  expect(f.deadlines.size).toBe(0)
  expect(f.messages(Page.SLEEP_ABORTED)).toHaveLength(1)
})
test("release before ack closes the page registration and ignores a late successful ack", async () => {
  const f = await sleepOwner(cleanup)
  const a = await f.begin()
  f.release()
  a.ack()
  expect(a.lane.result(a.attemptId)).toBe(-EAGAIN)
  expect(f.messages(Page.SLEEP_ABORTED)).toHaveLength(1)
  expect(f.deadlines.size).toBe(0)
})
