/**
 * A Worker that ends in the middle of `fork`, `exit`, `wait`, `pipe`, `read` or `write`, tried at every step. Another Worker
 * then undoes or finishes the change, and ends the programs of the lost one. In a process: `LAB_CORE=rust-checked bun
 * lab/core-rust/stopped.ts [SHARE OF]`. With `LAB_CORE=typescript` the same is asked of the TypeScript core.
 */
import { parkPlacement } from "../abi/placement.ts"
import type { Calls } from "../abi/calls.ts"
import { Signal, WaitId, WaitOption } from "../abi/wire.ts"
import { Hand } from "../combined/core/cases.ts"
import { type Stop, tryAll } from "../combined/core/stops.ts"
import { broken, clock, copyOf, differences, newWorker, OTHER, restore, stopClock, type Tables, tablesOf, WORKER, type World } from "../combined/core/world.ts"
import { Disposition } from "../combined/kernel/kernel.ts"
import { G, Job, NONE, P, PROC_BASE, ProcState, THREAD_OVER, W, WORKER_BASE } from "../combined/kernel/layout.ts"
import { makePlace, type Place } from "../combined/program.ts"
import { Task } from "../combined/task.ts"
import type { RustCore } from "./core.ts"
import { coreFile } from "./files.ts"
import { chooseCore } from "./version.ts"

const PAGE = 65536
const GUEST_PAGES = 2
const [IOVS, OUT, BUFFER] = [0, 256, 4096] as const
const WASI = "wasi_snapshot_preview1"
const PROC = "runtime_proc"
const WANTED = [[WASI, "fd_read"], [WASI, "fd_write"], [PROC, "pipe2"], [PROC, "waitid"]] as const
class Stopped extends Error {}

// ---- A program for each of the kernel's little worlds ----

const places = new WeakMap<World, Place>()
function placeOf(world: World): Place {
  const known = places.get(world)
  if (known) return known
  const placement = parkPlacement(world.calls as Calls<Task>, () => {
    throw new Error("nothing has to wait here")
  })
  const place = makePlace({ wanted: WANTED.map(([module, name]) => ({ module, name })), outside: { initial: GUEST_PAGES, maximum: GUEST_PAGES } }, world.calls, placement, world.kernel.core as RustCore | undefined)
  place.guest.bind(place.memory!)
  places.set(world, place)
  return place
}
function made(h: Hand, module: string, name: string, ...args: number[]): number {
  const place = placeOf(h.world)
  place.seat.proc = h.task
  place.beside?.enter(h.task.slot)
  return (place.imports[module]![name] as unknown as (...args: number[]) => number)(...args)
}
function moves(h: Hand, name: "fd_read" | "fd_write", fd: number, ...lengths: number[]): number {
  const { guest: { view } } = placeOf(h.world)
  lengths.forEach((length, i) => {
    view.setUint32(IOVS + i * 8, BUFFER, true)
    view.setUint32(IOVS + i * 8 + 4, length, true)
  })
  return made(h, WASI, name, fd, IOVS, lengths.length, OUT)
}
const pipe = (h: Hand, flags = 0): number => made(h, PROC, "pipe2", OUT, flags)
const read = (h: Hand, fd: number, ...lengths: number[]): number => moves(h, "fd_read", fd, ...lengths)
const write = (h: Hand, fd: number, ...lengths: number[]): number => moves(h, "fd_write", fd, ...lengths)
const wait = (h: Hand, events: number = WaitOption.EXITED, options = 0): number => made(h, PROC, "waitid", WaitId.ALL, 0, events | options | WaitOption.NOHANG, OUT)

// ---- Processes ----

/** A child of the calling process, in the Worker that is not lost. */
function child(h: Hand, worker: number = OTHER): Task {
  const { kernel } = h.world
  const slot = kernel.fork(h.task.slot)
  if (slot < 0) throw new Error(`fork: ${slot}`)
  const task = new Task(slot, kernel.proc(slot, P.Pid))
  kernel.setProc(slot, P.Worker, worker)
  return task
}
function thread(h: Hand, runs: boolean): number {
  const { kernel } = h.world
  kernel.addModule(0, Job.Thread)
  kernel.begin()
  kernel.setIdle(false)
  const { slot } = h.task
  const number = kernel.spawnThread(slot, 0, 0)
  if (number < 0) throw new Error(`a thread: ${number}`)
  h.task.threaded = true
  if (!runs) return NONE
  const at = kernel.nextJob()
  if (at === NONE) throw new Error("nobody took the thread")
  kernel.finishJob(at)
  return at
}
function going(h: Hand, act: (task: Task) => void, task: Task): void {
  const { proc } = h.world.seat
  h.world.seat.proc = task
  act(task)
  h.world.seat.proc = proc
}

/** The thread that a case has made. */
const LAST = { at: NONE }
/** What is made in one step. */
const single: Readonly<Record<string, Stop>> = {
  "fork": { call: (h) => h.world.kernel.fork(h.task.slot) },
  "fork with open files": { prepare: (h) => { pipe(h); h.open("/etc"); h.open("/open/a"); h.world.five.dup(0, 20, 0) }, call: (h) => h.world.kernel.fork(h.task.slot) },
  "fork into a row that was used": {
    prepare: (h) => {
      const one = child(h)
      going(h, () => { for (let i = 0; i < 9; i++) h.open("/etc") }, one)
      h.world.kernel.end(one.slot, 0)
      wait(h)
    },
    call: (h) => h.world.kernel.fork(h.task.slot),
  },
  "fork with the last number": { prepare: (h) => { h.world.words[G.NextPid] = 32_767 }, call: (h) => h.world.kernel.fork(h.task.slot) },
  "fork in a thread": { prepare: (h) => { LAST.at = thread(h, true) }, call: (h) => h.world.kernel.fork(LAST.at) },
  "pipe": { call: (h) => pipe(h) },
  "pipe that closes at exec": { prepare: (h) => void h.open("/etc"), call: (h) => pipe(h, 1) },
  "write a little": { prepare: (h) => void pipe(h), call: (h) => write(h, 1, 100) },
  "write several pieces": { prepare: (h) => void pipe(h), call: (h) => write(h, 1, 100, 0, 3000) },
  "write more than the small ring holds": { prepare: (h) => { pipe(h); write(h, 1, 3000) }, call: (h) => write(h, 1, 3000) },
  "write much": { prepare: (h) => void pipe(h), call: (h) => write(h, 1, 5000) },
  "read a part": { prepare: (h) => { pipe(h); write(h, 1, 3000) }, call: (h) => read(h, 0, 100) },
  "read everything": { prepare: (h) => { pipe(h); write(h, 1, 3000) }, call: (h) => read(h, 0, 5000) },
  "read everything of a large ring": { prepare: (h) => { pipe(h); write(h, 1, 60_000) }, call: (h) => read(h, 0, 5000, 60_000), several: true },
  "read over the end of the ring": { prepare: (h) => { pipe(h); write(h, 1, 3000); read(h, 0, 2000); write(h, 1, 3000) }, call: (h) => read(h, 0, 4096), several: true },
  "read at the end": { prepare: (h) => { pipe(h); h.world.five.close(1) }, call: (h) => read(h, 0, 100), quiet: true },
  "wait for one that has ended": { prepare: (h) => h.world.kernel.end(child(h).slot, 3 << 8), call: (h) => wait(h) },
  "wait, and let it be": { prepare: (h) => h.world.kernel.end(child(h).slot, 3 << 8), call: (h) => wait(h, WaitOption.EXITED, WaitOption.NOWAIT), quiet: true },
  "wait for one that has stopped": { prepare: (h) => void h.world.kernel.kill(child(h).pid, Signal.STOP), call: (h) => wait(h, WaitOption.STOPPED) },
  "wait in vain": { prepare: (h) => void child(h), call: (h) => wait(h), quiet: true },
}

/** The end of the calling process, which is alone in the lost Worker. Its parent, its children and everybody else live in the other one. */
interface End {
  prepare?(h: Hand): void
  /** Which thread leaves, or the process itself. */
  readonly slot?: (h: Hand) => number
  readonly status?: number
}
const STATUS = 5 << 8
const ends: Readonly<Record<string, End>> = {
  "exit": {},
  "exit with open files": { prepare: (h) => { h.open("/etc"); h.open("/open/a"); h.unlink("/open/a"); h.open("/home/u/file"); h.world.five.dup(2, 9, 0) } },
  "exit with pipes": { prepare: (h) => { pipe(h); write(h, 1, 3000); pipe(h); write(h, 3, 60_000); child(h); h.world.five.close(0); h.world.five.close(3) } },
  "exit with children": {
    prepare: (h) => {
      const [one, two] = [child(h), child(h)]
      child(h)
      h.world.kernel.end(one.slot, 0)
      h.world.kernel.kill(two.pid, Signal.STOP)
    },
  },
  "exit of the last that holds a group": {
    prepare: (h) => {
      const { kernel } = h.world
      const [one, two] = [child(h), child(h)]
      kernel.setpgid(h.task.slot, one.pid, one.pid)
      kernel.setpgid(h.task.slot, two.pid, one.pid)
      kernel.kill(two.pid, Signal.STOP)
    },
  },
  "exit whose parent does not ask": { prepare: (h) => void h.world.kernel.dispose(0, Signal.CHLD, Disposition.Ignore, false) },
  "exit whose parent is told": { prepare: (h) => void h.world.kernel.dispose(0, Signal.CHLD, Disposition.Handle, false) },
  "exit with threads": { prepare: (h) => { thread(h, true); thread(h, false) } },
  "end of the last thread": { prepare: (h) => { const at = thread(h, true); h.world.kernel.end(h.task.slot, THREAD_OVER); LAST.at = at }, slot: () => LAST.at },
  "end of a thread": { prepare: (h) => { LAST.at = thread(h, true) }, slot: () => LAST.at, status: THREAD_OVER },
  "end of the first thread": { prepare: (h) => void thread(h, true), status: THREAD_OVER },
}

/** Neither how often somebody was woken counts, nor what is noted about the lost Worker. Of a wait that has moved away, nobody asks the row. */
function comparable(live: Tables): Tables {
  const copy = copyOf(live)
  const { kernel: words, at } = copy
  for (let slot = 0; slot < at.processes; slot++) words[PROC_BASE + slot * P.WORDS + P.Wake] = 0
  for (const worker of [WORKER, OTHER]) for (const field of [W.Wake, W.Woken, W.Woken + 1]) words[WORKER_BASE + worker * W.WORDS + field] = 0
  for (const word of [G.OverWake, G.Demand, G.LocksRecovered, G.UpdatesUndone, G.WordsUndone]) words[word] = 0
  return copy
}
/** What `recover` makes of a stop at any step is what it makes of the tables before the call, or after it. */
async function tryEnd(name: string, { prepare, slot = (h) => h.task.slot, status = STATUS }: End): Promise<{ steps: number; bad: string[]; each: string }> {
  clock.now = 1_700_000_000_000
  const hand = new Hand(false)
  const { kernel, kernel: { memory }, at, tasks } = hand.world
  kernel.beFirst(0)
  for (const { slot } of tasks) kernel.setProc(slot, P.Worker, OTHER)
  const me = child(hand, WORKER)
  tasks.push(me)
  hand.world.seat.proc = me
  prepare?.(hand)
  const leaving = slot(hand)
  if (leaving === NONE) throw new Error(`${name}: nobody is there to leave`)
  const live = tablesOf(hand.world)
  const before = copyOf(live)
  const judge = newWorker(memory, at, OTHER, tasks)
  let left = Infinity
  const relics: Tables[] = []
  const step = (): void => {
    if (left-- > 0) return
    if (relics.length === 0) relics.push(copyOf(live))
    throw new Stopped()
  }
  const run = (steps: number): boolean => {
    restore(live, before)
    left = Infinity
    relics.length = 0
    const doomed = newWorker(memory, at, WORKER, tasks, step)
    left = steps
    try {
      doomed.kernel.end(leaving, status)
      return false
    } catch (error) {
      const [relic] = relics
      if (!(error instanceof Stopped) || !relic) throw error
      live.kernel.set(relic.kernel)
      live.store.set(relic.store)
      return true
    }
  }
  const lost = async (): Promise<Tables> => {
    await judge.kernel.recover(WORKER)
    return comparable(live)
  }
  restore(live, before)
  const old = await lost()
  const bad: string[] = []
  if (run(Infinity)) bad.push(`${name}: stopped too early`)
  const done = await lost()
  const count = { old: 0, done: 0 }
  let steps = 0
  for (; bad.length === 0 && run(steps); steps++) {
    const now = await lost()
    const say = (text: string): void => void bad.push(`${name}, stopped at step ${steps}: ${text}`)
    for (const text of broken(judge)) say(text)
    const [notOld, notDone] = [differences(now, old, true), differences(now, done, true)]
    if (notOld.length === 0) count.old++
    if (notDone.length === 0) count.done++
    if (notOld.length > 0 && notDone.length > 0) for (const text of notOld.concat("or", notDone)) say(text)
    if (kernel.proc(me.slot, P.State) === ProcState.Running) say("it still runs")
  }
  return { steps, bad, each: `${steps} steps, ${count.old} as if it had been killed, ${count.done} as if it had ended before` }
}

stopClock()
const [share = 0, of = 1] = process.argv.slice(2).map(Number)
await chooseCore(process.env.LAB_CORE, coreFile)
let total = 0
const bad: string[] = []
const only = process.env.LAB_STOP
const isMine = (name: string, i: number): boolean => (only ? name === only : i % of === share)
/** Say it at once, in case the rest takes too long. */
function tell(line: string, wrong: readonly string[]): void {
  console.log(wrong.length === 0 ? line : `${line}\n${wrong.slice(0, 20).join("\n")}`)
  bad.push(...wrong)
}
for (const name of Object.keys(single).filter(isMine)) for (const durable of [false, true]) {
  const tried = tryAll(name, single[name]!, durable)
  tell(`${name}${durable ? " (on disk)" : ""}: ${tried.steps} steps, ${tried.old} old, ${tried.done} done`, tried.bad)
  total += tried.steps
}
for (const name of Object.keys(ends).filter(isMine)) {
  const tried = await tryEnd(name, ends[name]!)
  tell(`${name}: ${tried.each}`, tried.bad)
  total += tried.steps
}
console.log(bad.length === 0 ? `ok: stopped ${total} times` : `WRONG: ${bad.length} lines above`)
process.exit(bad.length === 0 ? 0 : 1)
