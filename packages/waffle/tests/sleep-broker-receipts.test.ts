import { afterEach, expect, test } from "bun:test"
import {
  wakeSnapshot,
  walkOrdinarySnapshot,
} from "../browser/process-broker/continuation/snapshot.js"
import type { RuntimeChild } from "../browser/process-broker/image-records.js"
import { SleepReceipts } from "../browser/process-broker/sleep/receipt.js"
import { WakeEvents } from "../browser/process-broker/sleep/wake.js"
import { CapturedMemoryKind, SPARSE_SNAPSHOT_PAGE_BYTES } from "../browser/worker/contracts.js"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import { continuationImageOf } from "../interrupt/companion-store.js"
import { OwnerControlType } from "../proc/owner/message-types.js"
import type { SleepControlMessage } from "../proc/owner/service-messages.js"
import { ProcessErrno } from "../proc/types.js"
import { capture, participant } from "./sleep-broker-fixture.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"

useGlobalWorkerRestore(afterEach)

const joinKey = { pid: 8, generation: 3, sourceImageKey: 17, attemptId: 48 }
const record = continuationImageOf(participant)!
function receipts() {
  const child = { ownerImage: joinKey.sourceImageKey, continuationPin: { record } } as RuntimeChild
  const messages: SleepControlMessage[] = []
  const idle = Promise.withResolvers<boolean>()
  const pending = new SleepReceipts({
    source: () => child,
    idle: () => idle.promise,
    send: (message) => messages.push(message),
  })
  return { pending, idle, messages, child }
}

test("only one verified, authenticated capture after the socket fence gets a receipt", async () => {
  const { pending, idle, messages, child } = receipts()
  const snapshot = capture(joinKey.attemptId)
  await pending.capture(child, joinKey, snapshot)
  const opening = pending.begin(joinKey)
  await pending.capture(child, joinKey, snapshot)
  expect(messages).toEqual([])
  idle.resolve(true)
  await opening
  await pending.capture({ ...child }, joinKey, snapshot)
  await pending.capture(child, { ...joinKey, pid: 1 }, snapshot)
  await pending.capture(child, { ...joinKey, generation: 4 }, snapshot)
  await pending.capture(child, { ...joinKey, sourceImageKey: 3 }, snapshot)
  await pending.capture(child, { ...joinKey, attemptId: 49 }, capture(49))
  await pending.capture(child, joinKey, capture(49))
  expect(messages).toEqual([{ type: OwnerControlType.SLEEP_BEGIN_ACK, joinKey, ok: true }])
  await pending.capture(child, joinKey, snapshot)
  await pending.capture(child, joinKey, capture(joinKey.attemptId))
  expect(messages.at(1)).toEqual({ type: OwnerControlType.SLEEP_CAPTURE_STORED, joinKey })
  expect(pending.close({ ...joinKey, attemptId: 49 })).toBeUndefined()
  expect(pending.close(joinKey)?.snapshot).toBe(snapshot)
  await pending.capture(child, joinKey, snapshot)
  expect(messages).toHaveLength(2)
})

test("abort, disposal and invalid captures close the pending receipt", async () => {
  const { pending, idle, messages, child } = receipts()
  const opening = pending.begin(joinKey)
  pending.close(joinKey)
  idle.resolve(true)
  await opening
  expect(messages).toEqual([])
  await pending.begin(joinKey)
  const late = pending.capture(child, joinKey, capture(joinKey.attemptId))
  pending.clear()
  await late
  expect(messages).toHaveLength(1)
  await pending.begin(joinKey)
  await pending.capture(child, joinKey, { ...capture(joinKey.attemptId), generation: 99 })
  expect(messages.at(-1)).toEqual({ type: OwnerControlType.SLEEP_ABORT, joinKey })
  expect(pending.close(joinKey)).toBeUndefined()
})

test("transferring sparse data and indices twice preserves the canonical arena", () => {
  const snapshot = capture(46)
  const memory = snapshot.memory!
  snapshot.memory = {
    kind: CapturedMemoryKind.SPARSE,
    totalBytes: memory.totalBytes,
    pageBytes: SPARSE_SNAPSHOT_PAGE_BYTES,
    indices: new Uint32Array([0]),
    data: memory.data.slice(0, SPARSE_SNAPSHOT_PAGE_BYTES),
  }
  for (let i = 0; i < 2; i++) {
    const transient = wakeSnapshot(snapshot).memory!
    if (transient.kind !== CapturedMemoryKind.SPARSE) throw new Error("lost sparse capture")
    structuredClone(transient, { transfer: [transient.data, transient.indices.buffer] })
    expect(transient.data.byteLength).toBe(0)
    expect(transient.indices.length).toBe(0)
    expect(walkOrdinarySnapshot(snapshot, record.rewindMap).generation).toBe(1)
  }
})

test("only allocation notices pass a hidden wake, late owner grant drains the FIFO once", () => {
  const wake = { sleepId: 18, wakeEpoch: 13 }
  const stale = { ...wake, wakeEpoch: 12 }
  const deliveries: string[] = []
  const events = new WakeEvents(wake, {
    allocation: () => deliveries.push("charged"),
    send: (message) => deliveries.push(message.type),
  })
  events.message({ type: WorkerMessageType.WAKE_READY, wake: stale })
  events.message({
    type: WorkerMessageType.WAKE_FAILED,
    wake: stale,
    message: "old",
    errno: ProcessErrno.IO,
  })
  expect(events.canAdopt).toBe(false)
  events.message({
    type: WorkerMessageType.SHARED_CONTROL_ALLOCATION,
    buffer: new SharedArrayBuffer(4),
  })
  events.message({ type: WorkerMessageType.WAKE_READY, wake })
  events.message({ type: WorkerMessageType.WAKE_READY, wake })
  events.message({
    type: WorkerMessageType.WAKE_FAILED,
    wake,
    message: "late",
    errno: ProcessErrno.IO,
  })
  events.message({
    type: WorkerMessageType.SLEEP_CAPTURE,
    joinKey,
    snapshot: capture(joinKey.attemptId),
  })
  events.message({ type: WorkerMessageType.SLEEP_EXITED })
  expect(events.canAdopt).toBe(true)
  expect(deliveries).toEqual(["charged", OwnerControlType.WAKE_READY])
  events.adopt({
    message: (data) => deliveries.push(data.type),
    error: () => {},
    publicationFailed: () => {},
  })
  events.message({ type: WorkerMessageType.SLEEP_ELIGIBLE })
  expect(deliveries.slice(2)).toEqual([
    WorkerMessageType.SLEEP_CAPTURE,
    WorkerMessageType.SLEEP_EXITED,
    WorkerMessageType.SLEEP_ELIGIBLE,
  ])
})

test("a late socket attachment cannot forward readiness for a revoked attempt", async () => {
  const wake = { sleepId: 17, wakeEpoch: 3 }
  const attached = Promise.withResolvers<boolean>()
  const sent: SleepControlMessage[] = []
  const events = new WakeEvents(wake, {
    allocation: () => {},
    send: (message) => sent.push(message),
    socketReady: () => attached.promise,
  })
  events.message({ type: WorkerMessageType.WAKE_READY, wake })
  expect(sent).toHaveLength(0)
  events.reject()
  attached.resolve(true)
  await attached.promise
  await Promise.resolve()
  expect(sent).toHaveLength(0)
  expect(events.canAdopt).toBe(false)
})
