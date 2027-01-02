import { afterAll, expect, test } from "bun:test"
import { G, Job, NONE, P, W, WORKER_BASE, WorkerState } from "../../../kernel/tables/layout.ts"
import { selectedCore } from "../host-reply.ts"
import { chooseForFile } from "../scene.ts"
import { START } from "../core/relatives.ts"
import { forkChild } from "../processes.ts"
import { makeWorld, newWorker, OTHER } from "../world.ts"

await chooseForFile(afterAll)

const THIRD = 3
/** Two processes for which a program is to begin, and two Workers with nothing to do that know it. */
function twoToGive() {
  const { kernel, jobs, at, tasks, seat } = makeWorld()
  const rests = (worker: number) => {
    const { jobs: own } = newWorker(kernel.memory, at, worker, tasks)
    own.begin()
    own.addModule(START.module, START.kind)
    return own
  }
  const child = (): number => {
    const slot = forkChild(kernel, seat.proc.slot)
    if (slot < 0) throw new Error(`fork: ${slot}`)
    return slot
  }
  const [other, third] = [rests(OTHER), rests(THIRD)]
  const [first, second] = [child(), child()]
  /** The Worker that gets the process, or `NONE` when nobody with nothing to do is there for it. */
  const give = (slot: number): number =>
    jobs.dispatchJob(slot, START, false) ? kernel.proc(slot, P.Worker) : NONE
  const stateOf = (worker: number): number =>
    Atomics.load(kernel.words, WORKER_BASE + worker * W.WORDS + W.State)
  return { jobs, other, third, first, second, give, stateOf }
}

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

/** What a Worker does between the moment when it is given a process and the one when it takes it. */
const MEANWHILE: readonly (readonly [string, readonly boolean[]])[] = [
  ["does nothing", []],
  ["says once more that it has nothing to do", [true]],
  ["runs another program for a moment", [false, true]],
]
test.each(MEANWHILE)("a Worker that was given a process and %s gets no second one", (_, says) => {
  const { other, third, first, second, give } = twoToGive()
  expect(give(first)).toBe(OTHER)
  for (const isIdle of says) other.setIdle(isIdle)
  expect(give(second)).toBe(THIRD)
  expect([other.nextJob(false), third.nextJob(false)]).toEqual([first, second])
})

test("a process stays where it is when every Worker has been given one", () => {
  const { other, third, first, second, give } = twoToGive()
  third.setIdle(false)
  expect(give(first)).toBe(OTHER)
  other.setIdle(true)
  expect(give(second)).toBe(NONE)
  // Once the first has begun and ended, there is somebody for the second.
  other.finishJob(other.nextJob(false))
  other.setIdle(true)
  expect(give(second)).toBe(OTHER)
})

test("a Worker is busy from the moment when it takes a process, also one that only it could have", () => {
  const { jobs, other, first, second, give, stateOf } = twoToGive()
  jobs.giveJob(first, OTHER, START)
  expect(give(second)).toBe(THIRD)
  expect(other.nextJob(false)).toBe(first)
  expect(stateOf(OTHER)).toBe(WorkerState.Busy)
})
