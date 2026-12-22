import { expect, test } from "bun:test"
import { EAGAIN, ENOMEM } from "../core/control/errno.js"
import { SleepWaitKind, type SleepJoinKey } from "../core/control/sleep.js"
import { allocateSharedControl } from "../memory/control.js"
import { runSleepFinish, runSleepReserve } from "../proc/client/fork.js"
import {
  allocateOwnerRequestArea,
  OWNER_DOORBELL_BYTES,
  OwnerLaneView,
  OwnerRequestLane,
} from "../proc/owner/lane.js"
import {
  decodeOwnerRequestFrame,
  OwnerRequestKind,
  type DecodedOwnerRequest,
} from "../proc/owner/request-codec.js"
import { encodeSleepJoinKey } from "../proc/owner/continuation/sleep-codec.js"
import { createWorkerProcessTransport, workerProcessState } from "../proc/owner/worker-transport.js"

const read = { kind: SleepWaitKind.READ, endpointId: 2, generation: 1, maxBytes: 32 } as const

/** Settle the published frame between the guest's park-sequence read and its wait. */
function channel() {
  const transport = createWorkerProcessTransport()
  const state = workerProcessState(transport)
  const area = allocateOwnerRequestArea()
  const view = new OwnerLaneView(area)
  const doorbell = allocateSharedControl(OWNER_DOORBELL_BYTES)
  const lane = new OwnerRequestLane(area, doorbell)
  const park = new Int32Array(allocateSharedControl(Int32Array.BYTES_PER_ELEMENT))
  const key: SleepJoinKey = {
    sourceImageKey: 123,
    pid: transport.pid,
    generation: transport.generation,
    attemptId: lane.nextId,
  }
  const requests: DecodedOwnerRequest[] = []
  const reply = { reserve: 0, finish: 0, key }
  function service() {
    const claimed = view.claim()
    if (!claimed) return
    if ("errno" in claimed) throw new Error("Malformed frame")
    const frame = decodeOwnerRequestFrame(claimed.body, claimed.length)
    requests.push(frame)
    if (frame.kind === OwnerRequestKind.SLEEP_RESERVE)
      view.complete(claimed.id, reply.reserve, encodeSleepJoinKey(reply.key))
    else if (frame.kind === OwnerRequestKind.SLEEP_FINISH) view.complete(claimed.id, reply.finish)
    else throw new Error("Unexpected request kind")
    Atomics.add(park, 0, 1)
  }
  const context = {
    transport,
    lane,
    owner: {
      ...area,
      doorbell,
      fault: allocateSharedControl(Int32Array.BYTES_PER_ELEMENT),
      attachments: {
        postMessage() {
          throw new Error("Unexpected attachment")
        },
      },
    },
    park,
    wake: state.wake,
    admission: state.imageAdmission,
    checkImage() {},
    checkAlive: service,
    parkIfStopped() {},
    postMessage() {
      throw new Error("Unexpected page message")
    },
  }
  return { context, reply, requests }
}

test("sleep shares the continuation finish reservation without reusing an owner opcode", () => {
  const { context, reply, requests } = channel()
  expect(runSleepReserve(context, read)).toEqual(reply.key)
  expect(() => context.lane.checkIdle()).toThrow()
  const { attemptId } = reply.key
  expect(() => runSleepFinish(context, attemptId + 1, 0, 0)).toThrow()
  reply.finish = -EAGAIN
  expect(runSleepFinish(context, attemptId, ENOMEM, 5)).toBe(-EAGAIN)
  expect(requests).toEqual([
    { kind: OwnerRequestKind.SLEEP_RESERVE, wait: read },
    { kind: OwnerRequestKind.SLEEP_FINISH, attemptId, errno: ENOMEM, threadCpuMicros: 5 },
  ])
  expect(() => runSleepFinish(context, attemptId, 0, 0)).toThrow()
  context.lane.checkIdle()
})

test("the masked poll reply is scoped to the image generation and the lane attempt", () => {
  const { context, reply, requests } = channel()
  const wait = {
    kind: SleepWaitKind.POLL,
    endpoints: [{ endpointId: 1, generation: 3 }],
    previousMask: 1n << 50n,
  } as const
  reply.reserve = -EAGAIN
  expect(runSleepReserve(context, wait)).toBe(-EAGAIN)
  expect(requests[0]).toEqual({ kind: OwnerRequestKind.SLEEP_RESERVE, wait })
  reply.reserve = 0
  expect(() => runSleepReserve(context, wait)).toThrow("Invalid sleep reservation reply")
  reply.key = { ...reply.key, generation: reply.key.generation + 1, attemptId: context.lane.nextId }
  expect(() => runSleepReserve(context, wait)).toThrow("Invalid sleep reservation reply")
  context.lane.checkIdle()
})
