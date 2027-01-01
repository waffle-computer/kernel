import { afterAll, expect, test } from "bun:test"
import { G, Job, NONE, P, W, WORKER_BASE, WorkerState } from "../../../kernel/tables/layout.ts"
import { selectedCore } from "../host-reply.ts"
import { chooseForFile } from "../scene.ts"
import { START } from "../core/relatives.ts"
import { makeWorld, newWorker, OTHER } from "../world.ts"

await chooseForFile(afterAll)

test("a Worker may find an empty queue but cannot finish the missing job", () => {
  const { jobs } = makeWorld()
  jobs.begin()
  const slot = jobs.nextJob()
  expect(slot).toBe(NONE)
  try {
    jobs.finishJob(slot)
  } catch (error) {
    if (!(error instanceof Error)) throw error
    expect(error.constructor).toBe(Error)
    expect(error.message).toBe("no job for this Worker")
    expect(jobs.queued).toBe(0)
    return
  }
  throw new Error("finished a job that never arrived")
})

test("a request for a spare Worker leaves the other Worker rows alone", () => {
  const { kernel, jobs } = makeWorld()
  const { words, worker } = kernel
  const here = WORKER_BASE + worker * W.WORDS
  const next = here + W.WORDS
  const state = words[next + W.State]
  jobs.begin()
  expect(words[here + W.State]).toBe(WorkerState.Idle)
  jobs.setLoad(5)
  jobs.setActive(3)
  jobs.allow(OTHER, 77)
  expect(words[here + W.Load]).toBe(5)
  expect(words[here + W.Active]).toBe(3)
  expect(words[WORKER_BASE + OTHER * W.WORDS + W.Birth]).toBe(77)
  jobs.setIdle(false)
  expect(words[here + W.State]).toBe(WorkerState.Busy)
  jobs.setIdle(true)
  expect(words[here + W.State]).toBe(WorkerState.Idle)
  jobs.setRoom(2)
  jobs.setSpare(true)
  const before = Atomics.load(words, G.Demand)
  jobs.demandWorker()
  expect(Atomics.load(words, G.Demand)).toBe(before + 1)
  expect(jobs.room).toBe(2)
  expect(words[here + W.Spare]).toBe(1)
  expect(words[next + W.Spare]).toBe(0)
  jobs.setSpare(false)
  expect(words[here + W.Spare]).toBe(0)
  expect(words[next + W.State]).toBe(state)
})

test("a busy Worker takes its registered thread job and clears the job on completion", () => {
  const { kernel, jobs, seat, programs } = makeWorld()
  const { worker, words } = kernel
  const row = WORKER_BASE + worker * W.WORDS
  const program = 7
  const argument = 42
  jobs.addModule(program, Job.Thread)
  jobs.begin()
  jobs.setIdle(false)
  expect(words[row + W.State]).toBe(WorkerState.Busy)
  const home = seat.proc.slot
  const thread = programs.spawnThread(home, program, argument)
  expect(thread).toBeGreaterThan(0)
  const slot = jobs.nextJob()
  expect(slot).toBeGreaterThanOrEqual(0)
  expect(kernel.proc(slot, P.Home)).toBe(home)
  expect(kernel.proc(slot, P.Thread)).toBe(thread)
  expect(kernel.takeJob(slot)).toMatchObject({ kind: Job.Thread, module: program, value: argument })
  jobs.finishJob(slot)
  expect(kernel.proc(slot, P.Job)).toBe(Job.None)
  expect(jobs.nextJob()).toBe(NONE)
})

test("a job addressed to one Worker bypasses the queue", () => {
  const { kernel, jobs, at, tasks, seat } = makeWorld()
  const other = newWorker(kernel.memory, at, OTHER, tasks)
  other.jobs.begin()
  const { slot } = seat.proc
  jobs.giveJob(slot, OTHER, START)
  expect(jobs.queued).toBe(0)
  expect(other.jobs.nextJob(false)).toBe(slot)
  expect(kernel.proc(slot, P.Worker)).toBe(OTHER)
  expect(other.kernel.takeJob(slot)).toEqual(START)
  other.jobs.finishJob(slot)
  expect(kernel.proc(slot, P.Job)).toBe(Job.None)
})

for (const state of [WorkerState.Dead, WorkerState.Off])
  test(`a job for a Worker that is ${WorkerState[state]} waits in the queue for another one`, () => {
    const { kernel, jobs, at, tasks, seat } = makeWorld()
    jobs.begin()
    const other = newWorker(kernel.memory, at, OTHER, tasks)
    other.jobs.begin()
    const stamp = kernel.restingSince(OTHER)
    expect(jobs.retire(OTHER, stamp)).toBe(true)
    const core = selectedCore(kernel)
    // Once it is buried, another one may have its number.
    if (state === WorkerState.Off) {
      core.bury(OTHER)
      core.revive(OTHER)
    }
    expect(kernel.words[WORKER_BASE + OTHER * W.WORDS + W.State]).toBe(state)
    const { slot } = seat.proc
    expect(core.sendJob(slot, OTHER, START)).toBe(true)
    expect(jobs.queued).toBe(1)
    jobs.addModule(START.module, START.kind)
    expect(jobs.nextJob()).toBe(slot)
    expect(kernel.takeJob(slot)).toEqual(START)
    jobs.finishJob(slot)
  })

test("a job that needs an idle Worker waits only when queuing is allowed", () => {
  const { jobs, kernel, seat } = makeWorld()
  const { slot } = seat.proc
  expect(jobs.dispatchJob(slot, START, false)).toBe(false)
  expect(jobs.queued).toBe(0)
  expect(kernel.proc(slot, P.Job)).toBe(Job.None)
  expect(jobs.dispatchJob(slot, START, true)).toBe(true)
  expect(jobs.queued).toBe(1)
  jobs.begin()
  expect(jobs.nextJob()).toBe(NONE)
  expect(jobs.queued).toBe(1)
  jobs.addModule(START.module, START.kind)
  expect(jobs.nextJob()).toBe(slot)
  expect(kernel.takeJob(slot)).toEqual(START)
  expect(jobs.queued).toBe(0)
  jobs.finishJob(slot)
})
