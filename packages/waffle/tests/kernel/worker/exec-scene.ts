/**
 * A process with three threads, of which one runs another program while all of them leave the old one. One thread plays the page and
 * all Workers, so each case has exactly one order.
 */
import { HostSignals } from "../host-signals.ts"
import { ProgramStarts } from "../program-start.ts"
import { makeTask } from "../../../kernel/worker/task/task.ts"
import { signalFrom } from "./children.ts"
import { createHost, endProcess, forkProcess } from "../processes.ts"
import { giveMemory } from "../given-memory.ts"
import { expect } from "bun:test"
import {
  G,
  Job,
  LEAVING,
  M,
  MEMORY_BASE,
  P,
  PAGE_OWNER,
  ProcState,
  THREAD_OVER,
  signaled,
} from "../../../kernel/tables/layout.ts"
import { type JobRequest, MaskChange } from "../../../kernel/tables/process.ts"
import { formatFiles } from "../core.ts"
import { comparisonKernel, completed } from "../host-reply.ts"
import type { WorkerKernel } from "../../../kernel/worker/task/binding.ts"
import { begin as beginSystem, kernelLayout } from "../../../kernel/tables/memory.ts"
import { valueOf } from "../../../kernel/abi/child-status.ts"
import { Durable } from "../../../kernel/tables/store.ts"
import { newWorker, tablesFor, type World } from "../world.ts"
import "../../../kernel/core-install.ts"
import { SLOW } from "../../../kernel/abi/gate.ts"
import type { SignalMode } from "../../../kernel/abi/wire.ts"
import { type Answer, type Given, Program } from "../compare/program.ts"
import { auditKernel } from "../audit/kernel.ts"

/** Numbers of Workers. The last one starts the next program. */
export const [STARTER, FIRST, SECOND, THIRD, NEXT] = [1, 2, 3, 4, 5] as const
/** The number of the program that the process runs, and also of the one that it goes on with. */
export const PROGRAM = 3
const SOME_PAGES = 10
/** The kernel has no names for these. */
export const [USR1, USR2, TERM, CONT, STOP] = [10, 12, 15, 18, 19] as const

export const bits = (...signals: readonly number[]): number =>
  signals.reduce<number>((mask, signal) => mask | (1 << signal), 0)

export interface Thread {
  readonly slot: number
  readonly kernel: WorkerKernel
}

const at = kernelLayout({ pages: 256, processes: 64 })
interface System {
  readonly memory: SharedArrayBuffer
  readonly words: Int32Array
  /** The tables as an ended Worker left them, see `endedAt`. */
  readonly wordsThen: Int32Array
}
/**
 * Every scene of a file is in this memory, so a new one ends the one before it. It has 14 MB, and a test that ends a Worker at
 * each of its steps makes a scene for every step. A memory for each would be gigabytes of garbage.
 */
let system: System | undefined
/** Made with the first scene, because the file chooses its core before that. */
function systemHere(): System {
  if (system) return system
  const memory = tablesFor(at)
  const words = new Int32Array(memory)
  system = { memory, words, wordsThen: new Int32Array(words.length) }
  return system
}
/** What happens at each step of a Worker, by its number. */
const steps = new Map<number, () => void>()
const forWorker = (worker: number): World =>
  newWorker(systemHere().memory, at, worker, [], () => steps.get(worker)?.())

const WORD_BITS = 32
/** A Worker hears of a shared memory from the one that made it. Until then it gets no thread that runs in it. */
function learnMemory(kernel: WorkerKernel, memory: number): void {
  const { core, worker, words } = kernel
  if (core) completed(core.learnMemory(memory), "learn of the memory")
  else comparisonKernel(kernel).learnMemory(memory)
  const known = MEMORY_BASE + memory * M.WORDS + M.Known + Math.floor(worker / WORD_BITS)
  if ((Atomics.load(words, known) & (1 << (worker % WORD_BITS))) === 0)
    throw new Error(`Worker ${worker} does not know memory ${memory}`)
}

/** A process with three threads, each in a Worker of its own. The scene before it can't be used any more. */
export function scene() {
  const { memory, words } = systemHere()
  words.fill(0)
  beginSystem(memory)
  formatFiles(memory, at, Durable.NO)
  const { kernel: page } = forWorker(PAGE_OWNER)
  page.mutex.mayPark = false
  const begin = (worker: number, kind: Job): World => {
    const world = forWorker(worker)
    world.jobs.begin()
    world.jobs.addModule(PROGRAM, kind)
    return world
  }
  const { kernel: starter, jobs: starterJobs } = begin(STARTER, Job.Exec)
  starterJobs.setIdle(false)
  const parent = createHost(starter, STARTER)
  const slot = forkProcess(starter, parent)
  expect(slot).toBeGreaterThanOrEqual(0)
  const { kernel: home, jobs: homeJobs, programs } = begin(FIRST, Job.Exec)
  // Else it gets the next program too.
  homeJobs.setIdle(false)
  const job = start(Job.Exec)
  starterJobs.giveJob(slot, FIRST, job)
  const first: Thread = { slot: homeJobs.nextJob(), kernel: home }
  expect(first.slot).toBe(slot)
  homeJobs.finishJob(slot)
  const shared = giveMemory(home, slot, SOME_PAGES)
  const addThread = (worker: number): Thread => {
    const { kernel, jobs } = begin(worker, Job.Thread)
    learnMemory(kernel, shared)
    const tid = programs.spawnThread(slot, PROGRAM, 0)
    expect(tid).toBeGreaterThan(0)
    const thread = { slot: jobs.nextJob(), kernel }
    expect(thread.slot).toBeGreaterThanOrEqual(0)
    expect(kernel.proc(thread.slot, P.Thread)).toBe(tid)
    jobs.finishJob(thread.slot)
    return thread
  }
  const second = addThread(SECOND)
  const third = addThread(THIRD)
  const { kernel: next, jobs: nextJobs } = begin(NEXT, Job.Exec)
  const self = createHost(page, PAGE_OWNER)
  const pid = page.proc(slot, P.Pid)
  expect(pid).toBeGreaterThan(0)
  return { page, self, starter, parent, next, nextJobs, slot, pid, first, second, third }
}
export type Scene = ReturnType<typeof scene>

function start(kind: Job): JobRequest {
  return { kind, module: PROGRAM, block: 0, value: 0, bytes: 0, arena: 0, from: 0 }
}
export const exec = ({ slot, kernel }: Thread): void =>
  new ProgramStarts(kernel).replace(slot, start(Job.Exec), {
    path: "/bin/next",
    args: new Uint8Array(0),
    name: "next",
  })
/** The Worker of a thread once more, where the thread makes calls as its program does. */
export function placeOf({ page: { memory, at } }: Scene, { slot, kernel }: Thread): World {
  const home = kernel.proc(slot, P.Home)
  const caller = makeTask(slot, kernel.proc(home, P.Pid), home)
  return newWorker(memory, at, kernel.worker, [caller], () => {})
}
/** What the program of a thread calls, by the name of the import. */
export function callAs(
  all: Scene,
  thread: Thread,
  name: string,
  ...given: readonly Given[]
): number {
  const {
    by,
    tasks: [caller],
  } = placeOf(all, thread)
  return by.call(caller!, name, ...given)
}
/** The last call that the C library makes for a thread. Nobody finds the thread by its number then, and it gets no signals. */
export const retire = (all: Scene, thread: Thread): Answer =>
  new Program(placeOf(all, thread), true).leave()
/** The process that started the program sends it a signal. */
export const send = ({ starter, parent, pid }: Scene, signal: number): void =>
  signalFrom(starter, parent, pid, signal)
/** The same, from the process of the page. */
export const sendFromPage = ({ page, self, pid }: Scene, signal: number): void =>
  signalFrom(page, self, pid, signal)
/** The C library puts the signals of a thread off for good, and then the thread ends. */
export function endByItself({ slot, kernel }: Thread): void {
  new HostSignals(kernel).critical(slot, true)
  endProcess(kernel, slot, THREAD_OVER)
}
/** What its Worker does once it sees that the thread has to go. */
export function leave({ slot, kernel }: Thread): void {
  const why = kernel.proc(slot, P.Kill)
  expect(why).not.toBe(0)
  endProcess(kernel, slot, why === LEAVING ? kernel.exitOf(slot) : signaled(why))
}

/** Where the program has a mask. */
const SET_AT = 8
export interface Changed {
  /** `SLOW` when it needs the lock for it. */
  readonly result: number
  /** False when the change has fewer steps. */
  readonly isInside: boolean
}
/**
 * A thread changes its mask as programs do: without the lock where that goes, and else `withLock`. `happens` comes at the given
 * step of that at which nobody has the lock.
 */
export function changeMask(
  { page: { memory, at, mutex }, slot: home, pid }: Scene,
  { slot, kernel: { worker } }: Thread,
  how: MaskChange,
  signals: number,
  { step, happens, withLock = false, waits }: Interruption,
): Changed {
  let left = step
  const interrupt = (): void => {
    if (mutex.holder === 0 && --left === 0) happens()
  }
  const caller = makeTask(slot, pid, home)
  const { five, guest, kernel } = newWorker(memory, at, worker, [caller], interrupt)
  const awaitLock = kernel.awaitLock.bind(kernel)
  kernel.awaitLock = () => {
    waits?.()
    awaitLock()
  }
  // A program's masks begin with signal 1.
  guest.view.setBigUint64(SET_AT, BigInt(signals >>> 1), true)
  const result = five.quickMask(how, SET_AT, 0)
  if (result === SLOW && withLock) five.mask(how, SET_AT, 0)
  return { result, isInside: left <= 0 }
}
interface Interruption {
  readonly step: number
  readonly happens: () => void
  readonly withLock?: boolean
  /** Comes before the change waits for somebody who has the lock. Only Rust does that in the quick way. */
  readonly waits?: () => void
}

const signalsIn = (mask: number): string =>
  Array.from({ length: 32 }, (_, signal) => signal)
    .filter((signal) => mask & (1 << signal))
    .join(" ") || "none"
export const ended = (signal: number): string => `ended by ${signal}`
export const runs = (waiting = 0, blocked = 0, how = "runs"): string =>
  `the next program ${how}, waiting: ${signalsIn(waiting)}, blocked: ${signalsIn(blocked)}`

/** What became of the process, once a Worker has begun with its next program if there is one. */
export function outcome({ page, next, nextJobs, slot, parent }: Scene): string {
  if (page.proc(slot, P.State) !== ProcState.Zombie) {
    expect(nextJobs.nextJob()).toBe(slot)
    nextJobs.finishJob(slot)
    const kill = page.proc(slot, P.Kill)
    if (kill !== 0) endProcess(next, slot, signaled(kill))
  }
  expect(auditKernel(page)).toEqual([])
  if (page.proc(slot, P.State) === ProcState.Zombie) {
    expect(page.proc(parent, P.ChildStatus)).toBe(page.proc(slot, P.Status))
    return ended(page.proc(slot, P.Status))
  }
  const stopped = page.proc(slot, P.Stopped)
  if (stopped) expect(valueOf(page.proc(parent, P.ChildStatus))).toBe(stopped)
  const waiting = pending(page, slot)
  return runs(waiting, page.proc(slot, P.Blocked), stopped ? `is stopped by ${stopped}` : "runs")
}

/** At these checkpoints the program is running. Inspect both queues, including signals that it blocks. */
export function pending(kernel: WorkerKernel, slot: number): number {
  const home = kernel.homeOf(slot)
  expect(kernel.proc(home, P.After)).toBe(Job.None)
  return kernel.proc(slot, P.Pending) | kernel.proc(home, P.Shared)
}

/** A stopped process never runs a handler. A mask blocking everything would defer every due handler. */
export function deliverable({ kernel, slot }: Thread): boolean {
  if (!kernel.core) return comparisonKernel(kernel).deliverable(slot)
  return !kernel.isStopped(slot) && kernel.core.holdsBack(slot, -1)
}

export const Who = { First: "first", Second: "second", Third: "third" } as const
export type Who = (typeof Who)[keyof typeof Who]
const EVERYBODY = Object.values(Who)
/** All orders in which the threads can leave. */
export const ORDERS: readonly (readonly Who[])[] = EVERYBODY.flatMap((one) =>
  EVERYBODY.filter((two) => two !== one).map((two) => [
    one,
    two,
    EVERYBODY.find((three) => three !== one && three !== two)!,
  ]),
)
/** Each is the last one once. Whoever is last ends the process, or lets it go on with its next program. */
export const LAST: readonly (readonly Who[])[] = [
  [Who.Second, Who.Third, Who.First],
  [Who.First, Who.Third, Who.Second],
  [Who.First, Who.Second, Who.Third],
]
/** When something happens: before the exec, right after it, or when one, two or all threads have left. */
export const TIMES = [-1, 0, 1, 2, 3] as const
export type Time = (typeof TIMES)[number]
const timeName = (time: Time): string =>
  time === -1 ? "before the exec" : `after the exec, when ${time} of them have left`

/** The thread `by` calls exec, all threads leave in `order`, and `happens` comes at one point of it. */
interface Course {
  readonly by: Who
  readonly order: readonly Who[]
  readonly time: Time
  readonly happens: (scene: Scene) => void
}
function follow(all: Scene, { by, order, time, happens }: Course): string {
  if (time === -1) happens(all)
  exec(all[by])
  for (const [left, who] of order.entries()) {
    if (time === left) happens(all)
    leave(all[who])
  }
  if (time === order.length) happens(all)
  return outcome(all)
}
/** What is so before anything happens. `caller` is the thread that calls exec. */
export type Prepare = (scene: Scene, caller: Thread, others: readonly Thread[]) => void
/** Plays it for each order and each time. Answers those with another outcome. */
export function play(
  expected: (time: Time) => string,
  happens: (scene: Scene) => void,
  prepare: Prepare = () => {},
  times: readonly Time[] = TIMES,
  by: Who = Who.Second,
): string[] {
  const courses = ORDERS.flatMap((order) => times.map((time) => ({ by, order, time, happens })))
  return courses.flatMap((course) => {
    const all = scene()
    const others = EVERYBODY.filter((who) => who !== by).map((who) => all[who])
    prepare(all, all[by], others)
    const seen = follow(all, course)
    const { order, time } = course
    return seen === expected(time) ? [] : [`${timeName(time)} (${order.join(", ")}): ${seen}`]
  })
}
export const always = (result: string) => () => result
export const maskAll = (threads: readonly Thread[], ...signals: readonly number[]): void => {
  for (const thread of threads) mask(thread, ...signals)
}
export const mask = ({ slot, kernel }: Thread, ...signals: readonly number[]): void =>
  new HostSignals(kernel).changeMask(slot, MaskChange.Set, bits(...signals))
export type Disposed = SignalMode.DEFAULT | SignalMode.IGNORE | SignalMode.HANDLE
export const dispose = (all: Scene, signal: number, how: Disposed): void =>
  void expect(callAs(all, all.first, "signal", signal, how)).toBe(0)

/** A Worker is ended at one step of what it does. False when it was through before. */
export function endedAt(
  { words }: WorkerKernel,
  { worker }: WorkerKernel,
  step: number,
  act: () => void,
): boolean {
  const { wordsThen } = systemHere()
  let left = step
  const interruption = new Error("its Worker ends here")
  let isEnded = false
  steps.set(worker, () => {
    if (--left !== 0) return
    isEnded = true
    wordsThen.set(words)
    throw interruption
  })
  try {
    act()
  } catch (error) {
    if (error !== interruption) throw error
  } finally {
    steps.delete(worker)
  }
  // It would tidy up after an error. One that is ended doesn't.
  if (isEnded) words.set(wordsThen)
  return isEnded
}
export const WORKERS = { [Who.First]: FIRST, [Who.Second]: SECOND, [Who.Third]: THIRD } as const

/** The page cleans up after a Worker that has ended, which is counted once nothing of it is left. */
export async function recover({ page }: Scene, worker: number): Promise<void> {
  const deaths = page.words[G.Deaths]!
  await page.recover(worker)
  expect(page.words[G.Deaths]).toBe(deaths + 1)
}

type Leaves = (all: Scene, who: Who) => void
const leaves: Leaves = (all, who) => leave(all[who])
/** The threads leave in `order`, each as `go` does it, and the Worker of `gone` is ended at one step. */
async function endedLeaving(
  all: Scene,
  order: readonly Who[],
  gone: Who,
  step: number,
  go: Leaves,
): Promise<boolean> {
  let isInside = true
  for (const who of order) {
    if (who !== gone) {
      go(all, who)
      continue
    }
    isInside = endedAt(all.page, all[who].kernel, step, () => go(all, who))
    if (isInside) await recover(all, WORKERS[who])
  }
  return isInside
}
/** What comes of it when that Worker is ended at each of its steps, one after the other, and when it is through before. */
export async function atAnyStep<T>(
  begin: () => Scene,
  look: (all: Scene) => T,
  order: readonly Who[],
  gone: Who,
  go = leaves,
): Promise<T[]> {
  const seen = new Set<T>()
  let step = 1
  for (let isInside = true; isInside; step++) {
    const all = begin()
    isInside = await endedLeaving(all, order, gone, step, go)
    seen.add(look(all))
  }
  expect(step).toBeGreaterThan(5)
  return Array.from(seen)
}
