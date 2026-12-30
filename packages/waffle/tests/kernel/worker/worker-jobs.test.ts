import { afterAll, expect, test } from "bun:test"
import { G, Job, NONE, P, W, WORKER_BASE, WorkerState } from "../core.ts"
import { chooseForFile } from "../scene.ts"
import { START } from "../core/relatives.ts"
import {
  setLoad,
  setActive,
  allowWorker,
  giveJob,
  dispatchJob,
  addProgram,
  setIdle,
  beginWorker,
  demandWorker,
  finishJob,
  nextJob,
  queuedJobs,
  roomForWorkers,
  setRoom,
  setSpare,
} from "../worker-jobs.ts"
import { makeWorld, newWorker, OTHER } from "../world.ts"

await chooseForFile(afterAll)

test("a Worker may find an empty queue but cannot finish the missing job", () => {
  const { kernel } = makeWorld()
  beginWorker(kernel)
  const slot = nextJob(kernel)
  expect(slot).toBe(NONE)
  try {
    finishJob(kernel, slot)
  } catch (error) {
    if (!(error instanceof Error)) throw error
    expect(error.constructor).toBe(Error)
    expect(error.message).toBe("no job for this Worker")
    expect(queuedJobs(kernel)).toBe(0)
    return
  }
  throw new Error("finished a job that never arrived")
})

test("a request for a spare Worker leaves the other Worker rows alone", () => {
  const { kernel } = makeWorld()
  const { words, worker } = kernel
  const here = WORKER_BASE + worker * W.WORDS
  const next = here + W.WORDS
  const state = words[next + W.State]
  beginWorker(kernel)
  expect(words[here + W.State]).toBe(WorkerState.Idle)
  setLoad(kernel, 5)
  setActive(kernel, 3)
  allowWorker(kernel, OTHER, 77)
  expect(words[here + W.Load]).toBe(5)
  expect(words[here + W.Active]).toBe(3)
  expect(words[WORKER_BASE + OTHER * W.WORDS + W.Birth]).toBe(77)
  setRoom(kernel, 2)
  setSpare(kernel, true)
  const before = Atomics.load(words, G.Demand)
  demandWorker(kernel)
  expect(Atomics.load(words, G.Demand)).toBe(before + 1)
  expect(roomForWorkers(kernel)).toBe(2)
  expect(words[here + W.Spare]).toBe(1)
  expect(words[next + W.Spare]).toBe(0)
  setSpare(kernel, false)
  expect(words[here + W.Spare]).toBe(0)
  expect(words[next + W.State]).toBe(state)
})

test("a busy Worker takes its registered thread job and clears the job on completion", () => {
  const { kernel, seat } = makeWorld()
  const { worker, words } = kernel
  const row = WORKER_BASE + worker * W.WORDS
  const program = 7
  const argument = 42
  addProgram(kernel, program, Job.Thread)
  beginWorker(kernel)
  setIdle(kernel, false)
  expect(words[row + W.State]).toBe(WorkerState.Busy)
  const home = seat.proc.slot
  const thread = (kernel.core ?? kernel).spawnThread(home, program, argument, 0n)
  expect(thread).toBeGreaterThan(0)
  const slot = nextJob(kernel)
  expect(slot).toBeGreaterThanOrEqual(0)
  expect(kernel.proc(slot, P.Home)).toBe(home)
  expect(kernel.proc(slot, P.Thread)).toBe(thread)
  expect(kernel.takeJob(slot)).toMatchObject({ kind: Job.Thread, module: program, value: argument })
  finishJob(kernel, slot)
  expect(kernel.proc(slot, P.Job)).toBe(Job.None)
  expect(nextJob(kernel)).toBe(NONE)
})

test("a job addressed to one Worker bypasses the queue", () => {
  const { kernel, at, tasks, seat } = makeWorld()
  const other = newWorker(kernel.memory, at, OTHER, tasks).kernel
  beginWorker(other)
  const { slot } = seat.proc
  giveJob(kernel, slot, OTHER, START)
  expect(queuedJobs(kernel)).toBe(0)
  expect(nextJob(other, false)).toBe(slot)
  expect(kernel.proc(slot, P.Worker)).toBe(OTHER)
  expect(other.takeJob(slot)).toEqual(START)
  finishJob(other, slot)
  expect(kernel.proc(slot, P.Job)).toBe(Job.None)
})

test("a job that needs an idle Worker waits only when queuing is allowed", () => {
  const { kernel, seat } = makeWorld()
  const { slot } = seat.proc
  expect(dispatchJob(kernel, slot, START, false)).toBe(false)
  expect(queuedJobs(kernel)).toBe(0)
  expect(kernel.proc(slot, P.Job)).toBe(Job.None)
  expect(dispatchJob(kernel, slot, START, true)).toBe(true)
  expect(queuedJobs(kernel)).toBe(1)
  beginWorker(kernel)
  addProgram(kernel, START.module, START.kind)
  expect(nextJob(kernel)).toBe(slot)
  expect(kernel.takeJob(slot)).toEqual(START)
  expect(queuedJobs(kernel)).toBe(0)
  finishJob(kernel, slot)
})
