import { expect, test } from "bun:test"
import { controlLoad } from "../proc/control.js"
import { ProcessErrno } from "../proc/types.js"
import {
  CopyWord,
  NO_COPY,
  ParkLaneWord,
  PermitState,
  ProducerState,
  WriterState,
} from "../core/control/park-lane.js"
import { threadCopy, ATTEMPT } from "./fixtures/thread-copy.js"

const shouldNotCopy = async () => {
  throw new Error("copied without fencing every writer")
}
const refused = { errno: ProcessErrno.AGAIN }

test("a secondary fences main and a granted bootstrap before opening any new permits", async () => {
  const { main, row, threads, add, copy, armed } = threadCopy()
  const caller = add()
  threads.enter(caller.image)
  const bootstrap = add()
  const entry = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<number>()
  const copying = copy(async () => {
    entry.resolve()
    return finish.promise
  }, caller)
  expect(main.request()).toBe(ATTEMPT)
  expect(caller.request()).toBe(NO_COPY)
  expect(bootstrap.request()).toBe(ATTEMPT)
  expect(armed()).toBeTrue()
  threads.enter(bootstrap.image)
  const pending = add()
  expect(pending.permit()).toBe(PermitState.PENDING)
  expect(bootstrap.permit()).toBe(PermitState.GRANTED)
  Atomics.store(main.control, CopyWord.WRITER, WriterState.QUIET)
  threads.reconcileCopies()
  await Promise.resolve()
  expect(armed()).toBeTrue()
  Atomics.store(bootstrap.control, CopyWord.WRITER, WriterState.QUIET)
  threads.reconcileCopies()
  await entry.promise
  expect(armed()).toBeFalse()
  expect(controlLoad(row.imageAdmission)).toBe(main.generation)
  expect(controlLoad(row.signals.jobStop!)).toBe(0)
  expect(threads.publicTaskId(caller, bootstrap.image.tid)).toBe(bootstrap.image.task!.id)
  expect(threads.quorumAcked(main.handle.pid, main.generation, ATTEMPT)).toBeFalse()
  await expect(copy(shouldNotCopy)).rejects.toMatchObject(refused)
  finish.resolve(71)
  expect(await copying).toBe(71)
  expect(main.request()).toBe(NO_COPY)
  expect(bootstrap.request()).toBe(NO_COPY)
  expect(pending.permit()).toBe(PermitState.GRANTED)
  expect(bootstrap.permit()).toBe(PermitState.ENTERED)
})

test("an unconfirmed retiring writer prevents a copy until physical stop", async () => {
  const { threads, add, copy } = threadCopy()
  const waiting = add()
  const retiring = add()
  threads.retire(retiring.key)
  expect(retiring.image.copy).toBeUndefined()
  await expect(copy(shouldNotCopy)).rejects.toMatchObject(refused)
  expect(waiting.request()).toBe(NO_COPY)
  threads.imageStopped(retiring.key)
  Atomics.store(waiting.control, CopyWord.WRITER, WriterState.QUIET)
  expect(await copy(async () => waiting.request())).toBe(ATTEMPT)
})

test("timeout wakes each peer and respects a job stop that postponed admission", async () => {
  const { add, copy, expire, armed, stop, resume, threads } = threadCopy()
  const paused = add()
  Atomics.store(paused.control, CopyWord.WRITER, WriterState.QUIET)
  const active = add()
  const result = copy(shouldNotCopy)
  const pending = add()
  const wake = Atomics.load(paused.park, ParkLaneWord.PARK)
  stop()
  threads.enter(paused.image)
  expire()
  await expect(result).rejects.toMatchObject(refused)
  expect(armed()).toBeFalse()
  expect(Atomics.load(paused.park, ParkLaneWord.PARK)).not.toBe(wake)
  expect([active.request(), paused.request()]).toEqual([NO_COPY, NO_COPY])
  expect(pending.permit()).toBe(PermitState.PENDING)
  expect(paused.permit()).toBe(PermitState.GRANTED)
  resume()
  expect(pending.permit()).toBe(PermitState.GRANTED)
  expect(paused.permit()).toBe(PermitState.ENTERED)
})

test("retirement joins cancellation before releasing a live reader or its lane", async () => {
  const { add, copy, threads, holds } = threadCopy()
  const peer = add()
  Atomics.store(peer.control, CopyWord.WRITER, WriterState.QUIET)
  const entered = Promise.withResolvers<AbortSignal>()
  const joined = Promise.withResolvers<void>()
  const result = copy(async (signal) => {
    entered.resolve(signal)
    await joined.promise
  })
  const signal = await entered.promise
  threads.retire(peer.key)
  const retired = holds.get(peer.key)
  expect(retired).toBeDefined()
  expect(signal.aborted).toBeTrue()
  expect(peer.request()).toBe(ATTEMPT)
  joined.resolve()
  await expect(result).rejects.toMatchObject(refused)
  await retired
  expect(holds.size).toBe(0)
  expect(peer.request()).toBe(NO_COPY)
})

test("caller cancellation and peer loss settle acquisition without leaving a hold", async () => {
  const cancelled = threadCopy()
  const peer = cancelled.add()
  const reason = new Error("attempt abandoned")
  const attempt = cancelled.copy(shouldNotCopy)
  cancelled.abort.abort(reason)
  await expect(attempt).rejects.toBe(reason)
  expect(peer.request()).toBe(NO_COPY)
  expect(cancelled.armed()).toBeFalse()

  const lost = threadCopy()
  const image = lost.add()
  const result = lost.copy(shouldNotCopy)
  lost.threads.imageStopped(image.key)
  expect(lost.holds.has(image.key)).toBeTrue()
  await expect(result).rejects.toMatchObject(refused)
  expect(lost.holds.size).toBe(0)
  expect(image.request()).toBe(NO_COPY)
  expect(lost.armed()).toBeFalse()
})

test("the last exchange catches a refusal before the doorbell scan", async () => {
  const { main, add, copy } = threadCopy()
  const peer = add()
  Atomics.store(peer.control, CopyWord.WRITER, WriterState.QUIET)
  await expect(
    copy(async () => {
      Atomics.store(peer.control, CopyWord.REQUEST, -ATTEMPT)
    }),
  ).rejects.toMatchObject(refused)
  expect(peer.request()).toBe(NO_COPY)
  expect(Atomics.load(main.control, CopyWord.PRODUCER)).toBe(ProducerState.FREE)
})

test("an attaching producer refuses the copy before its pending map reaches the page", async () => {
  const { add, copy, armed } = threadCopy()
  const peer = add()
  Atomics.store(peer.control, CopyWord.WRITER, WriterState.ATTACHING)
  await expect(copy(shouldNotCopy)).rejects.toMatchObject(refused)
  expect(peer.request()).toBe(NO_COPY)
  expect(armed()).toBeFalse()
})

test("a stale caller and an exec seal can never authorize a snapshot", async () => {
  const { add, main, threads, copy, abort } = threadCopy()
  const peer = add()
  const stale = { ...main, generation: main.generation + 1 }
  await expect(
    threads.withCopyFence(stale, ATTEMPT, abort.signal, shouldNotCopy),
  ).rejects.toMatchObject(refused)
  const result = copy(shouldNotCopy)
  const pending = add()
  threads.sealExec(main.handle, peer.key, main.generation)
  await expect(result).rejects.toMatchObject(refused)
  expect(pending.permit()).toBe(PermitState.REVOKED)
  expect(peer.request()).toBe(NO_COPY)
})
