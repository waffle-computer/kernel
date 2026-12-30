/**
 * What went wrong once where the core in Rust ends and something else begins: a program's memory, the JavaScript around it, and
 * the answers between them. In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/borders.ts [CASE...]`.
 */
import { makeTask, type Task } from "../../../kernel/worker/task/task.ts"
import { act as applyAction, LibcOpen } from "../../../kernel/worker/task/spawn.ts"
import { completed } from "../host-reply.ts"
import { comparisonKernel, endProcess, forkChild, setProcessWord } from "../processes.ts"
import { LockKeeper } from "../lock-keeper.ts"
import { RustCore } from "../../../kernel/core/core.ts"
import { Worker } from "node:worker_threads"
import { type FileAction, FileActionKind } from "../../../kernel/abi/calls.ts"
import { SLOW } from "../../../kernel/abi/gate.ts"
import {
  ENXIO,
  FdFlag,
  Open,
  Resource,
  WaitId,
  WaitOption,
  Whence,
  SignalMode,
} from "../../../kernel/abi/wire.ts"
import { AREA } from "../../../kernel/core/area.ts"
import { type ChildStart, Ready, MaskChange, WaitResult } from "../../../kernel/tables/process.ts"
import {
  MASK_WORDS,
  LANES,
  Access,
  Errno,
  Futex,
  G,
  I as Pipe,
  Job,
  LEAVING,
  NONE,
  P,
  PIPE_BASE,
  PROC_BASE,
  ProcState,
  Signal,
  signaled,
  THREAD_OVER,
  WOULD_BLOCK,
} from "../../../kernel/tables/layout.ts"
import {
  InodeField,
  LoadState,
  PAGE,
  PAGE_WORDS,
  STEP_LOOKS,
  Head,
  IS_RETIRED,
  STEP_PAGES,
} from "../../../kernel/tables/store.ts"
import { Flag, Ctl } from "../../../kernel/tables/events.ts"
import { Epoll, EPOLL_BASE, MAX_EPOLLS, MAX_WATCHES } from "../../../kernel/tables/rows.ts"
import { Bell, makeBell } from "../../../kernel/lane/layout.ts"
import { Over } from "../../../kernel/tables/apps.ts"
import { Processes } from "../../../kernel/lane/processes.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { alarmOf, type AlarmSetting } from "../../../kernel/tables/alarms.ts"
import { Change } from "../../../kernel/tables/watches.ts"
import { readAlarm, setAlarm } from "../core.ts"
import { Unfinished } from "../../../kernel/worker/task/unfinished.ts"
import { copyInto, copyOf, type Tables, tablesOf } from "../compared-tables.ts"
import { PLACES } from "../../../tooling/kernel-numbers.ts"
import {
  answering,
  AT_CWD,
  GONE,
  idle,
  makeWorld,
  newTask,
  newWorker,
  OTHER,
  stopClock,
  USERS,
  WORKER,
  type World,
} from "../world.ts"
import { FIFO, makeFifo } from "./added.ts"
import { stopped } from "./broken.ts"
import { CheckedCore, TimedCore } from "./checked.ts"
import { Core, coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { eventsOf } from "./eventful.ts"
import { ColdFile } from "./cold-file.ts"
import { type Case, type Findings, runCases } from "./findings.ts"
import { Image, programOf } from "./image.ts"
import { LAST_CLOSE_CASES } from "./last-close.ts"
import { OUTSIDE_CASES } from "./outside-changes.ts"
import { IS_FREE_MEANWHILE, TOLD_CASES } from "./told.ts"
import { childOf, NEXT, START, thread } from "./relatives.ts"
import { Asleep, BUFFER, isLeft, JUMP, type Piece, Program, threadsMemory } from "./program.ts"
import {
  bytesOf,
  fill,
  fstat,
  identityOf,
  joinApp,
  kill,
  list,
  openAs,
  pipe,
  resize,
  Rights,
  save,
  seek,
  setLimits,
  stat,
  toldOf,
  truncate,
  write,
} from "./programs.ts"
import { chooseCore } from "./version.ts"
import { Watching } from "./watching.ts"
import { WatchProgram } from "./watching-program.ts"

const PIPE_BYTES = 65536
const PIPE_BUF = 4096
/** More than one step of the module. */
const LONG = 16384
/** Fits into one step, but goes out in parts when the pipe has less room. */
const PARTED = 6000
const OWN = 0x41
const FOREIGN = 0x53
const GIB = 2 ** 30
/** The largest system, where lists of who waits are longest. */
const MOST_PROCESSES = 1024
const CACHE_PAGES = 256
const FIRST_COPY = 10
/** `fd_cloexec` changes nothing then, and answers whether the descriptor goes at an exec. */
const ASK_CLOEXEC = 2
/** What a program's dispatcher answers after a handler with `SA_RESTART`. */
const RAN_AND_RESTARTS = 1 | 2
const chosen = coreNamed(process.env.LAB_CORE)
const isRust = chosen !== Core.TYPESCRIPT
const AFTER_THREADS =
  "descriptor lookups keep taking the lock after the last sibling leaves until exec"
const LOCK_NOT_GIVEN_BACK = "an update is through, and the stack is too full to give the lock back"
const WAIT_NOT_OVER = "a call has waited for the lock, and the stack is too full to give that back"
const LOST_AT_END = "a Worker is lost while a program ends, and its parent hears how it ended"

class Lost extends Error {}
/** A child ends that has so many files open, and its Worker is lost after `stop` steps of that. */
async function endLost(files: number, stop: number): Promise<{ isLost: boolean; status: number }> {
  const h = new Hand(false)
  const { kernel, at, tasks } = h.world
  const child = childOf(h, h.task, WORKER)
  as(h, child, () => Array.from({ length: files }, () => h.open("/etc/passwd")))
  const live = tablesOf(h.world)
  let relic: Tables | undefined
  let left = Infinity
  const doomed = newWorker(kernel.memory, at, WORKER, tasks, () => {
    if (left-- > 0) return
    relic ??= copyOf(live)
    throw new Lost()
  })
  left = stop
  try {
    endProcess(doomed.kernel, child.slot, 7)
  } catch (error) {
    if (!relic) throw error
    copyInto(live, relic)
    await newWorker(kernel.memory, at, OTHER, tasks).kernel.recover(WORKER)
  }
  return { isLost: relic !== undefined, status: kernel.proc(child.slot, P.Status) }
}
/** The stack has no room for `work` the first `times`. */
function cutShort(times: number, work: () => void): () => void {
  let left = times
  return () => {
    if (left === 0) return work()
    left--
    throw new RangeError("the stack is full")
  }
}
/** The same once, and with a name that tells which one it was: `cuts` has it then, and the error too. */
function cutOnce(cuts: string[], name: string, work: () => void): () => void {
  return () => {
    if (cuts.includes(name)) return work()
    cuts.push(name)
    throw new RangeError(name)
  }
}
/** What `work` throws when the stack has no room for it. */
function cutIn(work: () => unknown): string | undefined {
  try {
    work()
    return undefined
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    return error.message
  }
}
function isCutShort(work: () => unknown): boolean {
  return cutIn(work) !== undefined
}
/** More than any case here has. A call that goes on waiting would never end. */
const MOST_WAITS = 10
/** `arrive` runs each time when a call of this Worker begins to wait for the lock. Answers how often that was. */
function atLockWait(kernel: World["kernel"], arrive: () => void): () => number {
  const awaitLock = kernel.awaitLock.bind(kernel)
  // Whoever has it is played in this thread, so nobody would end a sleep.
  kernel.mutex.mayPark = false
  let waits = 0
  kernel.awaitLock = () => {
    if (waits === MOST_WAITS) throw new Error("the lock never comes free")
    waits++
    arrive()
    awaitLock()
  }
  return () => waits
}
/** After how many of the steps its parent hears something else than without the loss. */
async function stepsKilled(files: number): Promise<number> {
  const whole = await endLost(files, Infinity)
  let killed = 0
  for (let stop = 0; ; stop++) {
    const { isLost, status } = await endLost(files, stop)
    if (!isLost) return killed
    if (status !== whole.status) killed++
  }
}

const as = <T>(h: Hand, task: Task, act: () => T): T => {
  const { proc } = h.world.seat
  h.world.seat.proc = task
  const result = act()
  h.world.seat.proc = proc
  return result
}
/** A pipe whose reader, another process of this Worker, sleeps on it. */
function sleeping(
  h: Hand,
  count: number,
): { program: Program; readers: readonly Task[]; sleep(): void } {
  const program = new Program(h)
  program.pipe()
  const readers = Array.from({ length: count }, () => childOf(h, h.task, WORKER))
  const theirs = new Program(h)
  theirs.list([BUFFER, PIPE_BYTES])
  const sleep = (): void => {
    for (const reader of readers) as(h, reader, () => theirs.read(0))
  }
  sleep()
  return { program, readers, sleep }
}
/** Has the caller block a signal without anything else that JavaScript would do for it. `SLOW` when there is something to do. */
function blockAtOnce({ world: { five, guest } }: Hand, signal: number): number {
  // A program's masks begin with signal 1.
  guest.view.setBigUint64(BUFFER, 1n << BigInt(signal - 1), true)
  return five.quickMask(MaskChange.Block, BUFFER, 0)
}
/** Long after the test. */
const LATER: AlarmSetting = { left: 60_000, every: 0 }
/** The alarm as it was, and `next` in its place if there is one. */
function alarm({ world: { kernel } }: Hand, slot: number, next?: AlarmSetting): AlarmSetting {
  const old = { left: Number.NaN, every: Number.NaN }
  const { core } = kernel
  if (core) completed(core.exchangeAlarm(slot, old, next), "exchange the alarm")
  else if (next) setAlarm(comparisonKernel(kernel), slot, next, old)
  else readAlarm(comparisonKernel(kernel), slot, old)
  return old
}
/** The process has one thread that sees to its alarm and leaves, and then two others. One of them waits for a Worker again. */
function leaveOneRunning(f: Findings, isOlderWaiting: boolean): void {
  const h = new Hand(false)
  const { kernel } = h.world
  const process = childOf(h, h.task)
  const setter = thread(h, process, true)
  const [older, newer] = [thread(h, process, true), thread(h, process, true)]
  const [waiting, running] = isOlderWaiting ? [older, newer] : [newer, older]
  const job = { kind: Job.Thread, module: 0, block: 0, value: 0, bytes: 0, arena: 0, from: 0 }
  if (!h.world.jobs.dispatchJob(waiting, job, true))
    throw new Error("no job for the waiting thread")
  const keepers = (): string =>
    [older, newer].filter((slot) => alarmOf(kernel, slot) !== Infinity).join()
  const what = isOlderWaiting ? "the older one waits" : "the newer one waits"
  setLater(h, setter)
  endProcess(kernel, process.slot, THREAD_OVER)
  endProcess(kernel, setter, THREAD_OVER)
  f.equal(`${what}: who sees to it`, keepers(), String(running))
  endProcess(kernel, running, THREAD_OVER)
  f.equal(`${what}: who sees to it when no other runs`, keepers(), String(waiting))
  f.isWhole(h)
}
function setLater(h: Hand, slot: number): void {
  const { left, every } = alarm(h, slot, LATER)
  if (left !== 0 || every !== 0) throw new Error(`an alarm was set before: ${left}, ${every}`)
}
/** All orders in which a process loses its first thread and two others. */
const ORDERS = [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0],
] as const
/** `setter` has set the alarm. When whoever sees to it leaves, the first thread does if it is there, or else the next in the list. */
function leaveWithAlarm(f: Findings, order: readonly number[], setter: number): void {
  const h = new Hand(false)
  const { kernel } = h.world
  const process = childOf(h, h.task)
  const { slot: first } = process
  const threads = [first, thread(h, process, true), thread(h, process, true)]
  setLater(h, threads[setter]!)
  let keeper = threads[setter]!
  const going = new Set(threads)
  for (const slot of order.slice(0, -1).map((at) => threads[at]!)) {
    const wakes = new Map(threads.map((one) => [one, kernel.proc(one, P.Wake)]))
    going.delete(slot)
    endProcess(kernel, slot, THREAD_OVER)
    const isPassedOn = slot === keeper
    if (isPassedOn) keeper = going.has(first) ? first : kernel.nextThread(first)
    const course = `${order.join(" ")}, set by ${setter}, after ${threads.indexOf(slot)}`
    const seen = Array.from(going).filter((one) => alarmOf(kernel, one) !== Infinity)
    f.equal(`${course}: who sees to it`, seen.join(), String(keeper))
    if (isPassedOn)
      f.isTrue(`${course}: it was not woken`, kernel.proc(keeper, P.Wake) !== wakes.get(keeper))
  }
  endProcess(kernel, threads[order.at(-1)!]!, 0)
  f.equal("how it ends", kernel.proc(first, P.State), ProcState.Zombie)
  f.isWhole(h)
}
const processes = ({ world: { at, kernel } }: Hand): number =>
  Array.from({ length: at.processes }, (_, slot) => kernel.proc(slot, P.State)).filter(
    (state) => state !== ProcState.Free,
  ).length
const count = (bytes: Uint8Array, byte: number): number =>
  bytes.reduce((sum, one) => sum + (one === byte ? 1 : 0), 0)

/** Nobody waits here: a writer writes, a reader takes, and meanwhile another thread changes the length of the first piece. */
async function whileItChanges(f: Findings, pieces: readonly Piece[]): Promise<void> {
  const h = new Hand(false)
  const memory = new WebAssembly.Memory({ initial: 4, maximum: 4, shared: true })
  const writer = new Program(h, 4, memory)
  const helper = new Program(h)
  const [[, long]] = pieces as readonly [Piece]
  /** A pipe over which bytes of somebody else went. */
  const used = (): void => {
    helper.pipe()
    helper.fill(FOREIGN)
    helper.list([BUFFER, PIPE_BYTES])
    helper.write(1)
    for (const fd of [0, 1]) h.world.five.close(fd)
    helper.pipe()
  }
  writer.fill(OWN, long * 2)
  writer.list(...pieces)
  const source = `const { parentPort, workerData: { memory, long } } = require("node:worker_threads")
    const words = new Int32Array(memory.buffer)
    parentPort.postMessage(0)
    for (;;) for (let i = 0; i < 1000; i++) { Atomics.store(words, 1, 1); Atomics.store(words, 1, long) }`
  const changer = new Worker(source, { eval: true, workerData: { memory, long } })
  await new Promise((resolve) => changer.once("message", resolve))
  const begin = performance.now()
  let [writes, whole, foreign, apart] = [0, 0, 0, 0]
  while (performance.now() - begin < 3000) {
    used()
    for (let i = 0; i < 14; i++) {
      writer.write(1)
      const said = writer.moved
      helper.list([BUFFER, PIPE_BYTES])
      helper.read(0)
      const came = helper.moved!
      writes++
      if (came >= long) whole++
      if (said !== came) apart++
      foreign += count(helper.bytes.subarray(BUFFER, BUFFER + came), FOREIGN)
    }
    for (const fd of [0, 1]) h.world.five.close(fd)
  }
  await changer.terminate()
  f.isTrue(`the length changed in none of ${writes} writes`, whole > 0 && whole < writes)
  f.equal(`foreign bytes in ${writes} writes`, foreign, 0)
  f.equal(`writes of ${writes} that said another count`, apart, 0)
  f.isWhole(h)
}

/** Another thread changes what 1 is before lock number `k` of one write of `bytes` to it, for each `k`. The pipe has `room`. */
function changeBeforeEachLock(f: Findings, bytes: number, room: number): void {
  // Until a round in which the write was over before its lock number `k`.
  for (let k = 1, locks = k; locks >= k - 1 && k < 40; k++) {
    const h = new Hand(false)
    const { kernel } = h.world
    const [writer, reader] = [new Program(h), new Program(h)]
    writer.pipe()
    writer.pipe()
    const there = PIPE_BYTES - room
    writer.list([BUFFER, there])
    writer.write(1)
    // The reader is a process of its own, and keeps files of its own.
    reader.by = childOf(h, h.task, WORKER)
    thread(h, h.task, true)
    h.task.threaded = true
    const another = makeTask(h.task.slot, h.task.pid)
    writer.list([BUFFER, bytes])
    locks = 0
    let isIn = false
    const outside = (act: () => void): void => {
      if (isIn) return
      isIn = true
      act()
      isIn = false
    }
    const come = (): void => {
      h.world.meanwhile = come
      outside(() => void (++locks === k && h.other.by.dup(another, 3, 1, true, false)))
    }
    h.world.meanwhile = come
    const take = kernel.mutex.take.bind(kernel.mutex)
    kernel.mutex.take = () => {
      outside(() => void (++locks === k && h.other.by.dup(another, 3, 1, true, false)))
      return take()
    }
    let drained = 0
    const drain = (fd: number): number => {
      reader.list([BUFFER, PIPE_BYTES])
      return reader.read(fd) === 0 ? reader.moved! : 0
    }
    writer.onPark = () => outside(() => void (drained += drain(0)))
    f.equal(`${bytes} bytes, lock ${k}: write`, writer.write(1), 0)
    h.world.meanwhile = undefined
    kernel.mutex.take = take
    const first = drained + drain(0) - there
    const second = drain(2)
    f.isTrue(
      `${bytes} bytes, lock ${k}: ${first} bytes in the one pipe and ${second} in the other`,
      first === 0 || second === 0,
    )
    f.equal(`${bytes} bytes, lock ${k}: a kept file`, kernel.proc(h.task.slot, P.Uses), 0)
  }
}
/**
 * The parent reads much of a file, and in the middle a page of it is only on disk. While it waits, its child reads `theirs` bytes
 * of the file at `path`, or without one of the same open file. Whatever the parent gets has to be one piece of the file.
 */
function readWhileOneWaits(f: Findings, theirs: number, path?: string): void {
  const MUCH = 40_000
  const h = new Hand(true)
  const [reader, child] = [new Program(h), new Program(h)]
  const numbers = (program: Program, bytes: number): Uint32Array =>
    new Uint32Array(program.view.buffer, BUFFER, bytes / Uint32Array.BYTES_PER_ELEMENT)
  const fd = h.open("/open/long", { flags: Open.CREAT, write: true })
  numbers(reader, MUCH).forEach((_, index, all) => void (all[index] = index))
  reader.list([BUFFER, MUCH])
  f.equal("the file gets", reader.write(fd) === 0 ? reader.moved : 0, MUCH)
  reader.seekTo(fd, 0)
  const from = path === undefined ? fd : h.open(path)
  child.by = childOf(h, h.task, WORKER)
  const file = new ColdFile(h, "/open/long", 2)
  let parks = 0
  reader.onPark = () => {
    parks++
    file.answer()
    child.list([BUFFER, theirs])
    f.equal("the read of the child", child.read(from), 0)
  }
  reader.fill(0xff, MUCH)
  f.equal("read", reader.read(fd), 0)
  f.equal("waits", parks, 1)
  const got = numbers(reader, reader.moved!)
  const jump = got.findIndex((value, index) => value !== got[0]! + index)
  f.equal(`where the ${reader.moved} bytes have a gap`, jump, -1)
  f.equal("its count", reader.moved, MUCH)
  f.isWhole(h)
}

/** Another thread gives the descriptor 0 the file behind 1 when the call has made its first step. */
function swappedAfterOneStep(
  f: Findings,
  h: Hand,
  call: () => number | undefined,
): number | undefined {
  let locks = 0
  const swap = (): void => {
    h.world.meanwhile = ++locks < 2 ? swap : undefined
    if (locks === 2) h.other.by.dup(h.task, 1, 0, true, false)
  }
  h.world.meanwhile = swap
  const answer = call()
  h.world.meanwhile = undefined
  f.equal("the descriptor changed", locks, 2)
  return answer
}
/** A new file with so many holes that one step doesn't get to its start. Its descriptor. */
function longFile(f: Findings, h: Hand, path: string, looks = STEP_LOOKS): number {
  const fd = h.open(path, { flags: Open.CREAT, write: true })
  for (let at = 0; at <= looks + PAGE_WORDS; at += PAGE_WORDS) {
    h.world.by.seek(h.task, fd, at * PAGE, Whence.SET)
    f.equal("write", fill(h, fd, 1), 0)
  }
  return fd
}
/** Cuts a file by its path. What it answers is below 0 when it could not. */
type Cut = (h: Hand, path: string) => number
const truncateTo =
  (size: number): Cut =>
  (h, path) =>
    -truncate(h, path, size)
const emptied: Cut = (h, path) => h.open(path, { flags: Open.TRUNC, write: true })

/** Runs `act` when a call takes the lock for the time `when`. Afterwards this ends the watch and says whether it ran. */
function atLock({ world }: Hand, when: number, act: () => void): () => boolean {
  let locks = 0
  const come = (): void => {
    world.meanwhile = come
    if (++locks === when) act()
  }
  world.meanwhile = come
  return () => {
    world.meanwhile = undefined
    return locks >= when
  }
}
/** Another Worker makes a file without bytes. */
function makeOutside(h: Hand, path: string, size: number): void {
  h.root(`make ${path}`, (by) => {
    const fd = by.open(h.task, AT_CWD, path, true, Open.CREAT, Access.Write, 0, 0o666)
    if (fd < 0) return fd
    const made = by.truncate(h.task, fd, size)
    by.close(h.task, fd)
    return made
  })
}
/** Opens files until the process may have no more, or until there are none. Whether it was the process. */
function fillsUp(h: Hand): boolean {
  let last = 0
  while (last >= 0) last = h.open("/etc/passwd")
  return last === -Errno.MFILE
}
/** `cut` leaves `size` bytes, and when it takes the lock for the time `when` another file gets the name. Only one is cut. */
function renamedMeanwhile(f: Findings, when: number, size: number, cut: Cut): void {
  const h = new Hand(false)
  const { by } = h.world
  const [own, other] = ["/open/own", "/open/other"]
  const kept = longFile(f, h, own)
  const long = h.look(own).size
  fill(h, h.open(other, { flags: Open.CREAT, write: true }), LONG)
  const isRenamed = atLock(h, when, () => h.rename(other, own))
  f.isTrue(`it works, renamed at lock ${when}`, cut(h, own) >= 0)
  if (!isRenamed()) h.rename(other, own)
  const sizes = `${by.seek(h.task, kept, 0, Whence.END)} and ${h.look(own).size}`
  const isOneCut = sizes === `${long} and ${size}` || sizes === `${size} and ${LONG}`
  f.isTrue(`one of the two is cut, not ${sizes}`, isOneCut)
  f.equal("a file that the thread still keeps", h.world.kernel.proc(h.task.slot, P.Uses), 0)
  f.isWhole(h)
}

/** The same, but the file moves away and nothing takes its name. It is cut, or it is whole and the call says that it is gone. */
function movedMeanwhile(f: Findings, when: number, size: number, cut: Cut): void {
  const h = new Hand(false)
  h.world.five.close(longFile(f, h, "/open/own"))
  const long = h.look("/open/own").size
  const isMoved = atLock(h, when, () => h.rename("/open/own", "/open/moved"))
  const answer = cut(h, "/open/own")
  const left = h.look(isMoved() ? "/open/moved" : "/open/own").size
  const said = `${left} bytes and the answer ${answer}`
  f.isTrue(`renamed at lock ${when}: ${said}`, left === (answer < 0 ? long : size))
  f.isWhole(h)
}

const cases: Readonly<Record<string, Case>> = {
  ...LAST_CLOSE_CASES,
  ...TOLD_CASES,
  ...OUTSIDE_CASES,
  "a length of 2 GiB and more"(f) {
    const lengths = [2 * GIB, 2 * GIB + 1, 4 * GIB - Errno.PIPE, 4 * GIB + WOULD_BLOCK]
    for (const bytes of lengths) {
      const h = new Hand(false)
      const program = new Program(h, 65536)
      const all = [Math.min(BUFFER, 4 * GIB - bytes), bytes] as const
      program.pipe()
      program.list([BUFFER, 5])
      program.write(1)
      program.list(all)
      f.equal(`read of ${bytes}`, program.read(0), 0)
      f.equal(`read of ${bytes}, its count`, program.moved, 5)
      program.list(all)
      f.equal(`write of ${bytes}`, program.write(1), undefined)
      f.isWhole(h)
      // Another Worker can go on.
      h.other.kernel.mutex.mayPark = false
      f.isTrue("another Worker forks", h.other.processes.tryFork(h.world.tasks[1]!.slot) >= 0)
    }
  },
  "the page gives everything up: every Worker is told to stop, and whoever sleeps is woken"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const { slot } = childOf(h, h.task)
    const before = kernel.proc(slot, P.Wake)
    h.world.jobs.dismissAll()
    f.isTrue("a process that sleeps is woken", kernel.proc(slot, P.Wake) !== before)
    f.isTrue("another Worker doesn't get the lock", !h.other.kernel.mutex.tryTake())
  },
  "the list of pieces changes while a write waits"(f) {
    const others: readonly Piece[] = [
      [BUFFER, 1],
      [2 ** 32 - 16, 4000],
    ]
    for (const other of others) {
      const h = new Hand(false)
      const writer = new Program(h)
      const reader = new Program(h)
      h.as(1)
      writer.pipe()
      writer.fill(FOREIGN)
      writer.list([BUFFER, PIPE_BYTES])
      writer.write(1)
      for (const fd of [0, 1]) h.world.five.close(fd)
      h.as(0)
      writer.pipe()
      writer.fill(OWN)
      writer.list([BUFFER, 62_000])
      writer.write(1)
      writer.list([BUFFER, 4000])
      reader.list([BUFFER, 62_000])
      writer.onPark = () => {
        reader.read(0)
        writer.list(other)
      }
      const answer = writer.write(1)
      const said = answer === 0 ? writer.moved : 0
      reader.list([BUFFER, 5000])
      const came = reader.read(0) === 0 ? reader.moved! : 0
      f.equal("what the write says and what comes", said, came)
      f.equal("foreign bytes", count(reader.bytes.subarray(BUFFER, BUFFER + came), FOREIGN), 0)
      f.isWhole(h)
    }
  },
  "the second piece leaves the memory while the first waits"(f) {
    const h = new Hand(false)
    const [writer, reader] = [new Program(h), new Program(h)]
    writer.pipe()
    writer.list([BUFFER, PIPE_BYTES])
    writer.write(1)
    writer.list([BUFFER, 8000], [BUFFER, 8000])
    reader.list([BUFFER, PIPE_BYTES])
    writer.onPark = () => {
      reader.read(0)
      writer.list([BUFFER, 8000], [2 ** 32 - 16, 8000])
    }
    const answer = writer.write(1)
    const said = answer === 0 ? writer.moved : 0
    f.equal("what the write says and what comes", said, reader.read(0) === 0 ? reader.moved : 0)
    f.isWhole(h)
  },
  "another thread changes a length all the time": (f) => whileItChanges(f, [[BUFFER, 4000]]),
  "another thread changes the first of two lengths": (f) =>
    whileItChanges(f, [
      [BUFFER, 4000],
      [BUFFER, 50],
    ]),

  "what follows a wake throws"(f) {
    for (const readers of [1, 2]) {
      const h = new Hand(false)
      const { kernel } = h.world
      const { program, readers: all } = sleeping(h, readers)
      const heard = new Set<number>()
      let fails = 1
      kernel.onWake = (slot) => {
        if (fails-- > 0) throw new RangeError("Maximum call stack size exceeded.")
        heard.add(slot)
      }
      program.list([BUFFER, 5])
      try {
        program.write(1)
      } catch {}
      program.write(1)
      f.equal(
        `readers of ${readers} that heard of it`,
        all.filter(({ slot }) => heard.has(slot)).length,
        readers,
      )
      f.isWhole(h)
    }
  },
  "a stack that is full"(f) {
    const h = new Hand(false)
    const { kernel, words } = h.world
    const { program, readers, sleep } = sleeping(h, 1)
    const [{ slot }] = readers as readonly [Task]
    const list = PIPE_BASE + Pipe.ReadWait + (slot >>> 5)
    const isAsleep = (): boolean => (words[list]! & (1 << (slot & 31))) !== 0
    const waiting = new Map<number, { wake(): void }>()
    let heard = 0
    // As deep as what a page does then.
    const resumed = (): void => {
      h.world.jobs.setActive(1)
      h.world.jobs.setIdle(false)
    }
    const wake = (): void => {
      if (kernel.isStopped(slot)) return
      resumed()
      performance.now()
      heard++
    }
    const woken = (at: number): void => waiting.get(at)?.wake()
    kernel.onWake = (at) => woken(at)
    waiting.set(slot, { wake })
    program.list([BUFFER, 5])
    const write = program.rawWrite
    let [isDone, threw] = [false, false]
    // From the deepest frame up, each one tries to write, until the reader is off the list.
    const dive = (): void => {
      try {
        dive()
      } catch {}
      if (isDone) return
      threw = true
      try {
        write(1)
        threw = false
      } catch {}
      if (!isAsleep()) isDone = true
    }
    // Frames of different sizes, so that the stack ends at different places of the call.
    const starts = Array.from({ length: 64 }, (_, size) => {
      const names = Array.from({ length: size + 1 }, (_, index) => `a${index}`)
      const source = `let ${names.map((name, index) => `${name} = ${index}`).join()}; go(); return ${names.join("+")}`
      return new Function("go", source) as (go: () => void) => number
    })
    let [rounds, cut, lost] = [0, 0, 0]
    const begin = performance.now()
    while (performance.now() - begin < 10_000 && rounds < 1000) {
      program.place.seat.proc = h.task
      program.place.beside?.enter(h.task.slot)
      for (let i = 0; i < 5 && !isAsleep(); i++) sleep()
      if (!isAsleep()) throw new Error("the reader does not sleep")
      ;[heard, isDone] = [0, false]
      starts[rounds++ % starts.length]!(dive)
      if (!isDone) continue
      if (threw) cut++
      // The writer goes on as usual.
      write(1)
      if (heard === 0) lost++
    }
    f.isTrue(
      `no write of ${rounds} was cut off after it had taken the reader off the list`,
      cut > 0,
    )
    f.equal(`readers of ${cut} that nobody woke`, lost, 0)
    f.isWhole(h)
  },

  [LOCK_NOT_GIVEN_BACK](f) {
    const h = new Hand(false)
    const kernel = comparisonKernel(h.world.kernel)
    const { slot } = h.task
    const { mutex } = kernel
    h.world.by.setSignal(h.task, Signal.INT, SignalMode.HANDLE)
    let heard = 0
    kernel.onWake = () => void heard++
    // Once at the end of the update, and once more when that is cleaned up.
    const drop = mutex.drop.bind(mutex)
    mutex.drop = cutShort(2, drop)
    f.isTrue(
      "the update did not throw",
      isCutShort(() => kernel.update(() => kernel.sendLocked(slot, Signal.INT))),
    )
    f.isTrue("the lock was given back", mutex.held())
    f.isTrue("the signal does not wait", kernel.deliverable(slot))
    kernel.update(() => {})
    f.equal("wakes after the next update", heard, 1)
    f.isWhole(h)
  },
  [WAIT_NOT_OVER](f) {
    const h = new Hand(false)
    const { by, kernel, signals, words, at } = h.world
    const { core, mutex } = kernel
    if (!(core instanceof RustCore)) throw new Error("no core to clean up")
    const { slot, pid } = h.task
    by.setSignal(h.task, Signal.INT, SignalMode.HANDLE)
    let heard = 0
    kernel.onWake = () => void heard++
    const rival = new LockKeeper(kernel, OTHER)
    rival.take()
    const waits = atLockWait(kernel, () => {
      if (waits() === 1) rival.drop()
    })
    // The wait has the lock by then. Its call is cleaned up, and that is cut short too.
    const cuts: string[] = []
    mutex.drop = cutOnce(cuts, "the end of the wait", mutex.drop.bind(mutex))
    core.abandon = cutOnce(cuts, "what cleans up", core.abandon.bind(core))
    f.equal(
      "what the signal was cut short by",
      cutIn(() => signals.kill(pid, Signal.INT)),
      "what cleans up",
    )
    f.equal("all that was cut short", cuts.join(", "), "the end of the wait, what cleans up")
    f.equal("waits for the lock", waits(), 1)
    f.isTrue("the lock was given back", mutex.held())
    f.equal("the signal waits already", kernel.deliverable(slot), false)
    f.equal("the same signal once more", signals.kill(pid, Signal.INT), 0)
    f.equal("its Worker takes back the lock that it still had", waits(), 2)
    f.equal("the lock after that", words[at.base + Head.LOCK], 0)
    f.isTrue("the signal does not wait", kernel.deliverable(slot))
    f.equal("wakes", heard, 1)
    f.isWhole(h)
  },
  "a signal is sent, and the stack is too full to wake whoever takes it"(f) {
    const h = new Hand(false)
    const { by, kernel, signals, tasks } = h.world
    const { slot, pid } = h.task
    const other = tasks[1]!
    for (const task of [h.task, other]) by.setSignal(task, Signal.INT, SignalMode.HANDLE)
    let heard = 0
    // Once at the end of the change, and once more when that is cleaned up.
    const hear = cutShort(2, () => void heard++)
    kernel.onWake = (at) => {
      if (at === slot) hear()
    }
    f.isTrue(
      "the signal did not throw",
      isCutShort(() => signals.kill(pid, Signal.INT)),
    )
    f.isTrue("the signal does not wait", kernel.deliverable(slot))
    f.equal("wakes until then", heard, 0)
    f.equal("the next change", signals.kill(other.pid, Signal.INT), 0)
    f.isTrue("the signal of the other one does not wait", kernel.deliverable(other.slot))
    f.equal("wakes after the next change", heard, 1)
    f.isWhole(h)
  },
  "a signal has told a program to end, and then nothing stops it"(f) {
    for (const signal of [Signal.STOP, Signal.TSTP]) {
      const h = new Hand(false)
      const { kernel } = h.world
      const child = childOf(h, h.task)
      f.equal("the first signal", kill(h, child.pid, Signal.INT), 0)
      f.equal("the second one", kill(h, child.pid, signal), 0)
      f.equal("what stops it", kernel.proc(child.slot, P.Stopped), 0)
      f.equal("what ends it", kernel.proc(child.slot, P.Kill), Signal.INT)
      f.isWhole(h)
    }
  },
  "a Worker is given up, and the next program of its process waits for another one"(f) {
    const h = new Hand(false)
    const { kernel, words } = h.world
    const process = childOf(h, h.task)
    const second = thread(h, process, true)
    setProcessWord(kernel, second, P.Worker, OTHER)
    h.world.programs.replace(second, START, NEXT)
    endProcess(kernel, process.slot, 0)
    f.equal("while the other thread runs", kernel.proc(process.slot, P.State), ProcState.Running)
    const demand = words[G.Demand]!
    kernel.condemn(OTHER)
    f.equal("then", kernel.proc(process.slot, P.State), ProcState.Ready)
    f.isTrue("the page hears of that", words[G.Demand] !== demand)
    f.isWhole(h)
  },
  async "a thread is lost while it holds the others, and another one has begun the next program"(
    f,
  ) {
    const h = new Hand(false)
    const { kernel } = h.world
    const process = childOf(h, h.task)
    const second = thread(h, process, true)
    setProcessWord(kernel, second, P.Worker, GONE)
    f.isTrue("the second one holds the others", h.world.processes.holdThreads(second))
    h.world.programs.replace(process.slot, START, NEXT)
    kernel.condemn(GONE)
    endProcess(kernel, process.slot, kernel.exitOf(process.slot))
    await kernel.recover(GONE)
    f.equal("the process goes on", kernel.proc(process.slot, P.State), ProcState.Ready)
    f.equal("with one thread", kernel.proc(process.slot, P.Threads), 0)
    // Each thread of the next program looks at this before it runs, and a `fork` waits until it holds the others.
    f.isTrue("its threads may run", !kernel.mustHold(process.slot))
    f.isTrue("one can hold the others", h.world.processes.holdThreads(process.slot))
    f.isWhole(h)
  },
  [AFTER_THREADS](f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const program = new Program(h)
    const fd = h.open("/open/a")
    program.from = h.open("/open")
    const look = (when: string, locks: boolean): void => {
      const check = (name: string, call: () => number | undefined): void => {
        let locked = false
        h.world.meanwhile = () => {
          locked = true
        }
        f.equal(`${when}, ${name}`, call(), 0)
        h.world.meanwhile = undefined
        f.equal(`${when}, ${name} takes the lock`, locked, locks)
      }
      check("fstat", () => program.fstat(fd))
      check("fdstat", () => program.fdstat(fd))
      check("relative stat", () => program.stat("a"))
    }
    look("before the first sibling", false)
    const sibling = thread(h, h.task, true)
    look("with a sibling", true)
    endProcess(kernel, sibling, THREAD_OVER)
    look("after its exit", true)
    const child = childOf(h, h.task)
    program.by = child
    look("after fork", true)
    h.world.programs.prepareExec(child.slot)
    look("after exec", false)
    program.by = h.task
    look("in the parent", true)
    f.isWhole(h)
  },
  async [LOST_AT_END](f) {
    const [few, many] = [await stepsKilled(1), await stepsKilled(4)]
    f.isTrue("it can be lost before the end has begun", few > 0)
    // With each file that it closes there are more steps, and in none of these has it been killed.
    f.equal("steps after which it was killed, with more files", many, few)
  },
  "a child ends while its parent turns into another program"(f) {
    for (const signal of [Signal.STOP, Signal.TSTP]) {
      const h = new Hand(false)
      const { kernel } = h.world
      const parent = h.task
      const child = childOf(h, parent)
      thread(h, parent, true)
      h.world.by.setSignal(parent, Signal.CHLD, SignalMode.HANDLE)
      const job = { kind: Job.Exec, module: 0, block: 0, value: 0, bytes: 0, arena: 0, from: 0 }
      h.world.programs.replace(parent.slot, job, {
        path: "/bin/next",
        args: new Uint8Array(0),
        name: "next",
      })
      h.world.signals.kill(parent.pid, signal)
      endProcess(kernel, child.slot, 0)
      f.isWhole(h)
    }
  },
  "SIGHUP for a process whose only thread has not begun"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const me = childOf(h, h.task)
    const [one, two] = [childOf(h, me), childOf(h, me)]
    h.world.tasks.push(me, one, two)
    h.world.seat.proc = one
    f.isTrue("the file opens", h.open("/open/a") >= 0)
    h.unlink("/open/a")
    f.equal("a group of its own", h.world.by.call(me, "setpgid", one.pid, one.pid), 0)
    f.equal("the other one in it", h.world.by.call(me, "setpgid", two.pid, one.pid), 0)
    thread(h, one, false)
    endProcess(kernel, one.slot, THREAD_OVER)
    h.world.signals.kill(two.pid, Signal.STOP)
    f.isWhole(h)
    endProcess(kernel, me.slot, 0)
    f.isWhole(h)
  },
  "a process that ends after its first thread is not left by that any more"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const process = childOf(h, h.task)
    const last = thread(h, process, true)
    endProcess(kernel, process.slot, THREAD_OVER)
    f.equal("while the other runs", kernel.proc(process.slot, P.FirstLeft), 1)
    endProcess(kernel, last, 0)
    f.equal("how it ends", kernel.proc(process.slot, P.State), ProcState.Zombie)
    f.equal("at its end", kernel.proc(process.slot, P.FirstLeft), 0)
    f.isWhole(h)
  },
  // Only TypeScript knows what is in `/proc`. In the tables the folder is empty.
  "a folder has the names that are computed for it"(f) {
    const h = new Hand(false)
    h.addProc()
    h.open("/proc")
    f.equal("the list", list(h, 0), 0)
    const names = new TextDecoder("latin1").decode(bytesOf(h))
    for (const name of ["uptime", "self", String(h.task.pid)])
      f.isTrue(`${name} is missing`, names.includes(name))
    f.isWhole(h)
  },
  "the name of a descriptor leads to the same pipe as the descriptor"(f) {
    const h = new Hand(false)
    h.addProc()
    // So that the number of the pipe is not that of either end.
    h.open("/open/a")
    pipe(h)
    for (const fd of [1, 2]) {
      f.equal(`fstat of ${fd}`, fstat(h, fd), 0)
      const opened = identityOf(h)
      f.equal(`stat by the name of ${fd}`, stat(h, `/proc/self/fd/${fd}`), 0)
      f.equal(`what the name of ${fd} leads to`, identityOf(h), opened)
    }
    f.isWhole(h)
  },
  "a descriptor of a FIFO tells what its name does, and has no place and no size of its own"(f) {
    const h = new Hand(false)
    makeFifo(h.world)
    pipe(h)
    const fd = openAs(h, FIFO, Rights.BOTH)
    f.isTrue("open", fd > 0)
    write(h, fd, 1)
    f.equal("stat", stat(h, FIFO), 0)
    const named = toldOf(h)
    f.equal("fstat", fstat(h, fd), 0)
    f.equal("what it tells", toldOf(h), named)
    f.equal("lseek", seek(h, fd, 0), Errno.SPIPE)
    f.equal("fsync", save(h, fd), Errno.INVAL)
    f.equal("ftruncate", resize(h, fd, 0), Errno.INVAL)
    f.isWhole(h)
  },
  "a limit of descriptors holds for every call that opens something"(f) {
    const h = new Hand(false)
    const epoll = (): number => h.world.by.call(h.task, "epoll_create1", 0)
    f.equal("the limit", setLimits(h, Resource.DESCRIPTORS, [2n, 4n]), 0)
    f.equal("the first one", epoll(), 0)
    f.equal("the last one", epoll(), 1)
    f.equal("one too many", epoll(), -Errno.MFILE)
    f.equal("a higher limit", setLimits(h, Resource.DESCRIPTORS, [3n, 4n]), 0)
    f.equal("one more", epoll(), 2)
    f.isWhole(h)
  },
  "the thread that sees to the alarm leaves"(f) {
    for (const order of ORDERS) for (const setter of order) leaveWithAlarm(f, order, setter)
  },
  "the alarm goes to a thread that runs, and not to one that still waits for a Worker"(f) {
    for (const isOlderWaiting of [false, true]) leaveOneRunning(f, isOlderWaiting)
  },
  "a child begins without an alarm"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const { slot } = h.task
    setLater(h, slot)
    const child = childOf(h, h.task)
    f.equal("in a new row", alarm(h, child.slot).left, 0)
    setLater(h, child.slot)
    endProcess(kernel, child.slot, 0)
    f.equal("wait", new Program(h).waitid(WaitId.ALL, 0, WaitOption.EXITED), 0)
    const next = childOf(h, h.task)
    f.equal("the row", next.slot, child.slot)
    f.equal("in a row that had one", alarm(h, next.slot).left, 0)
    f.isTrue("the parent has none any more", alarm(h, slot).left > 0)
    f.isWhole(h)
  },
  "the page ends the system only through the port of its first process"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const { slot } = h.task
    f.equal("be first", h.world.programs.beFirst(slot), 0)
    const pid = kernel.proc(slot, P.Pid)
    const ports = new Processes(kernel, new AbortController().signal)
    const first = ports.of(pid)
    if (kernel.core) {
      const stale = kernel.core.signalProcess(pid, Signal.KILL, slot + 1, true)
      f.equal("a stale port", stale, -Errno.SRCH)
    }
    f.equal("a runner cannot stop the system", h.world.signals.kill(pid, Signal.KILL), 0)
    f.equal("still running", kernel.words[G.Over], Over.NO)
    ports.kill(first)
    f.equal("the page can", kernel.words[G.Over], Over.STOPPED)
    f.isWhole(h)
  },
  "a spawned child that may not have its group is not there"(f) {
    const h = new Hand(false)
    h.open("/etc")
    const before = processes(h)
    const spawn = (start: Partial<ChildStart>): number =>
      h.world.processes.trySpawn(h.task.slot, {
        beginsSession: false,
        group: 0,
        mask: 0,
        defaults: 0,
        ...start,
      })
    const NOBODY = 30_000
    f.equal("in a group that is not there", spawn({ group: NOBODY }), -Errno.PERM)
    f.equal("in a group below 0", spawn({ group: -1 }), -Errno.INVAL)
    f.equal("with a session, and in a group", spawn({ beginsSession: true }), -Errno.PERM)
    f.equal("processes", processes(h), before)
    f.equal(
      "a wait for a child",
      new Program(h).waitid(WaitId.ALL, 0, WaitOption.EXITED),
      -Errno.CHILD,
    )
    f.isTrue("one that may", spawn({}) > 0)
    f.equal("processes then", processes(h), before + 1)
    f.isWhole(h)
  },
  "fork of a thread that was told to end"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    setProcessWord(kernel, h.task.slot, P.Kill, Signal.KILL)
    const before = processes(h)
    f.equal("fork", h.world.processes.tryFork(h.task.slot), -Errno.AGAIN)
    f.equal("processes", processes(h), before)
    f.equal("the lock", h.world.words[h.world.at.base + Head.LOCK], 0)
  },
  "waitid that does not ask for ended children"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    const child = childOf(h, h.task)
    h.world.processes.end(child.slot, 0)
    f.equal("only a zombie", program.waitid(WaitId.ALL, 0, WaitOption.STOPPED), -Errno.CHILD)
    childOf(h, h.task)
    f.equal("a living one too", program.waitid(WaitId.ALL, 0, WaitOption.STOPPED), undefined)
    f.equal("asked for", program.waitid(WaitId.ALL, 0, WaitOption.EXITED), 0)
    f.isWhole(h)
  },
  "a parent hears that a program has stopped when no thread of it runs"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const [parent, child] = [new Program(h), childOf(h, h.task)]
    const second = thread(h, child, true)
    const heardOf = (): number | undefined => {
      const options = WaitOption.EXITED | WaitOption.STOPPED | WaitOption.NOHANG
      f.equal("waitid", parent.waitid(WaitId.ALL, 0, options), 0)
      return parent.moved
    }
    for (const slot of [child.slot, second]) h.world.programs.setRunning(slot, true)
    h.world.signals.kill(child.pid, Signal.STOP)
    f.equal("while two threads run", heardOf(), 0)
    h.world.programs.setRunning(child.slot, false)
    h.world.processes.stoodStill(child.slot)
    f.equal("while one runs", heardOf(), 0)
    endProcess(kernel, second, THREAD_OVER)
    f.equal("when that has ended", heardOf(), child.pid)
    f.equal("once more", heardOf(), 0)
    f.isWhole(h)
  },
  "a Worker is lost after its thread stood still, and before it says so"(f) {
    for (const what of ["the program was told to stop", "another thread holds the others"]) {
      const h = new Hand(false)
      const { kernel } = h.world
      const [parent, child] = [new Program(h), childOf(h, h.task)]
      const second = thread(h, child, true)
      setProcessWord(kernel, second, P.Worker, GONE)
      h.world.programs.setRunning(second, true)
      const isHolding = what !== "the program was told to stop"
      if (isHolding)
        f.isTrue(`${what}: it is the only one`, h.world.processes.holdThreads(child.slot))
      else h.world.signals.kill(child.pid, Signal.STOP)
      h.world.programs.setRunning(second, false)
      const before = kernel.proc(child.slot, P.Wake)
      kernel.condemn(GONE)
      f.isTrue(`${what}: the first thread wakes`, kernel.proc(child.slot, P.Wake) !== before)
      f.equal(`${what}: and has to leave`, kernel.proc(child.slot, P.Kill), LEAVING)
      f.equal(`${what}: how all end`, kernel.exitOf(child.slot), signaled(Signal.KILL))
      endProcess(kernel, child.slot, kernel.exitOf(child.slot))
      f.equal(`${what}: waitid`, parent.waitid(WaitId.ALL, 0, WaitOption.EXITED), 0)
      f.equal(`${what}: who has ended`, parent.moved, child.pid)
      f.isWhole(h)
    }
  },
  "a thread that is missing in the list of its process ends"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const child = childOf(h, h.task)
    const second = thread(h, child, true)
    const CPU = 7
    setProcessWord(kernel, second, P.Cpu, CPU)
    setProcessWord(kernel, second, P.Active, 1)
    setProcessWord(kernel, child.slot, P.NextThread, 0)
    const end = (): void => endProcess(kernel, second, THREAD_OVER)
    // With Rust the whole system ends, so nothing goes on after it.
    if (kernel.core) return stopped(f, h, PLACES.ThreadOutsideItsProcess, second, end)
    let threw = false
    try {
      end()
    } catch {
      threw = true
    }
    f.isTrue("its end throws, and nobody looks for it for ever", threw)
    const waits = atLockWait(h.other.kernel, () => {})
    const made = h.other.by.mkdir(h.task, AT_CWD, "/open/more", 0o755)
    f.equal("a change of another Worker", made, 0)
    f.isTrue("it is not there", h.world.root.isThere("/open/more"))
    f.equal("how often that one waits for the lock", waits(), 0)
    f.equal("whether the thread still runs", kernel.proc(second, P.Active), 1)
    f.equal("CPU time of threads that are over", kernel.proc(child.slot, P.CpuPast), 0)
    f.equal("threads that are left", kernel.proc(child.slot, P.Threads), 1)
    setProcessWord(kernel, child.slot, P.NextThread, second + 1)
    end()
    f.equal("CPU time after its end", kernel.proc(child.slot, P.CpuPast), CPU)
    f.equal("threads after its end", kernel.proc(child.slot, P.Threads), 0)
    f.isWhole(h)
  },
  "the end of a child stops a program that runs"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const [above, parent] = [new Program(h), childOf(h, h.task)]
    const child = childOf(h, parent)
    const heardOf = (): number | undefined => {
      const options = WaitOption.EXITED | WaitOption.STOPPED | WaitOption.NOHANG
      f.equal("waitid", above.waitid(WaitId.ALL, 0, options), 0)
      return above.moved
    }
    h.world.by.setGroup(h.task, parent.pid, parent.pid)
    h.world.by.setSignal(parent, Signal.CHLD, SignalMode.HANDLE)
    // It has just let in what was held back, and hasn't looked yet.
    setProcessWord(kernel, parent.slot, P.Blocked, -1)
    h.world.signals.kill(parent.pid, Signal.TSTP)
    setProcessWord(kernel, parent.slot, P.Blocked, 0)
    h.world.programs.setRunning(parent.slot, true)
    endProcess(kernel, child.slot, 0)
    f.equal("what stops it", kernel.proc(parent.slot, P.Stopped), Signal.TSTP)
    f.equal("while it runs", heardOf(), 0)
    h.world.programs.setRunning(parent.slot, false)
    h.world.processes.stoodStill(parent.slot)
    f.equal("when it stands still", heardOf(), parent.pid)
    f.isWhole(h)
  },
  "a list of which the pipe has room for a part"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    program.pipe()
    f.equal("non-blocking", h.world.by.setFlags(h.task, 1, FdFlag.NONBLOCK), 0)
    program.list([BUFFER, PIPE_BYTES])
    f.equal("the pipe gets full", program.write(1) === 0 ? program.moved : 0, PIPE_BYTES)
    const room = 65
    program.list([BUFFER, room])
    f.equal("a reader makes room", program.read(0) === 0 ? program.moved : 0, room)
    // The second piece alone would have to fit, but the list as a whole is longer than `PIPE_BUF`.
    program.list([BUFFER, 64], [BUFFER, 100], [BUFFER, 5000])
    f.equal("write", program.write(1), 0)
    f.equal("its count", program.moved, room)
    f.isWhole(h)
  },
  // As a whole it is longer than `PIPE_BUF`, so its end may go in parts as well.
  "the end of a long write goes into less room than it needs"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    program.pipe()
    const reader = new Program(h)
    reader.by = childOf(h, h.task, WORKER)
    reader.list([BUFFER, 64])
    const inPipe: number[] = []
    program.onPark = () => {
      inPipe.push(h.world.words[PIPE_BASE + Pipe.Head]! - h.world.words[PIPE_BASE + Pipe.Tail]!)
      if (inPipe.length > 1) throw new Asleep("it waits again")
      f.equal("read", reader.read(0), 0)
    }
    program.list([BUFFER, PIPE_BYTES + 300])
    f.equal("write", program.write(1), undefined)
    f.equal("in the pipe when it waits", inPipe.join(), [PIPE_BYTES, PIPE_BYTES].join())
    f.isWhole(h)
  },
  "a handler runs while a part of a write is out"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    program.pipe()
    h.world.by.setSignal(h.task, Signal.INT, SignalMode.HANDLE)
    let handled = 0
    program.place.seat.dispatch = () => {
      if (h.world.signals.claimSignal(h.task.slot) !== Signal.INT) return 0
      handled++
      return RAN_AND_RESTARTS
    }
    let waits = 0
    program.onPark = () => {
      if (++waits > 1) throw new Asleep("it waits again")
      h.world.signals.kill(h.task.pid, Signal.INT)
    }
    program.list([BUFFER, PIPE_BYTES + 5000])
    f.equal("write", program.write(1), 0)
    f.equal("its count", program.moved, PIPE_BYTES)
    f.equal("handlers that ran", handled, 1)
    f.isWhole(h)
  },

  "somebody has the lock when a read comes"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const program = new Program(h)
    const fd = h.open("/home/u/file")
    // The position is shared from now on, so each read takes the lock.
    forkChild(kernel, h.task.slot)
    program.list([BUFFER, 100], [BUFFER + 100, 100])
    const rival = new LockKeeper(kernel, OTHER)
    rival.take()
    // It lets go as soon as the call begins to wait.
    const waits = atLockWait(kernel, () => rival.drop())
    f.equal("read", program.read(fd), 0)
    f.equal("its count", program.moved, 200)
    f.equal("waits for the lock", waits(), 1)
    f.isWhole(h)
  },
  "a call waits once for a retired lock holder and then makes progress"(f) {
    const h = new Hand(false)
    const { kernel, words, at } = h.world
    const program = new Program(h)
    program.pipe()
    program.list([BUFFER, 5])
    const retired = at.base + Head.RETIRED + OTHER + 1
    // Who has the lock was told to stop. JavaScript finds that out only after it has tried to get the lock like any other.
    new LockKeeper(kernel, OTHER).take()
    words[retired]! |= IS_RETIRED
    const waits = atLockWait(kernel, () => {})
    f.equal("write", program.write(1), 0)
    f.equal("waits for the lock", waits(), 1)
    f.equal("read", program.read(0), 0)
    f.equal("its count", program.moved, 5)
    f.equal("no second wait for the lock", waits(), 1)
    words[retired]! &= ~IS_RETIRED
    f.isWhole(h)
  },
  "somebody has the lock when a long read goes on"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const [writer, reader] = [new Program(h), new Program(h)]
    writer.pipe()
    writer.list([BUFFER, LONG])
    f.equal("write", writer.write(1), 0)
    const rival = new LockKeeper(kernel, OTHER)
    let locks = 0
    const come = (): void => {
      h.world.meanwhile = ++locks < 2 ? come : undefined
      if (locks === 2) rival.take()
    }
    h.world.meanwhile = come
    const waits = atLockWait(kernel, () => rival.drop())
    reader.list([BUFFER, LONG])
    f.equal("read", reader.read(0), 0)
    f.equal("its count", reader.moved, LONG)
    f.equal("waits for the lock", waits(), 1)
    f.isWhole(h)
  },
  "another thread changes the descriptor before each lock of a long write": (f) =>
    changeBeforeEachLock(f, LONG, 9000),
  "another thread changes the descriptor before each lock of a write that fits into one step"(f) {
    for (const bytes of [PIPE_BUF + 1, PARTED, AREA.STAGE_BYTES])
      changeBeforeEachLock(f, bytes, 3000)
  },
  "a SIGPIPE handler of a process with threads writes much to another pipe"(f) {
    for (const jumps of [false, true]) {
      const h = new Hand(false)
      const { kernel } = h.world
      const [writer, reader] = [new Program(h), new Program(h)]
      writer.pipe()
      writer.pipe()
      thread(h, h.task, true)
      h.task.threaded = true
      const { slot } = h.task
      h.world.by.setSignal(h.task, Signal.PIPE, SignalMode.HANDLE)
      writer.list([BUFFER, LONG])
      let locks = 0
      const come = (): void => {
        h.world.meanwhile = ++locks < 2 ? come : undefined
        if (locks === 2) h.other.by.close(h.task, 0)
      }
      h.world.meanwhile = come
      let handled = 0
      const writeMuch = (): void => {
        writer.list([BUFFER, LONG])
        f.equal("a write to the other pipe", writer.write(3), 0)
        f.equal("its count", writer.moved, LONG)
      }
      writer.place.seat.dispatch = () => {
        handled++
        setProcessWord(kernel, slot, P.Pending, 0)
        setProcessWord(kernel, slot, P.Shared, 0)
        f.equal("a file that the thread keeps in the handler", kernel.proc(slot, P.Uses), 0)
        if (jumps) throw JUMP
        writeMuch()
        return 1
      }
      f.equal(
        "it jumps",
        isLeft(() => writer.write(1)),
        jumps,
      )
      h.world.meanwhile = undefined
      if (jumps) writeMuch()
      f.equal("handlers that ran", handled, 1)
      reader.list([BUFFER, PIPE_BYTES])
      f.equal("bytes in the other pipe", reader.read(2) === 0 ? reader.moved : 0, LONG)
      f.isWhole(h)
    }
  },
  "another thread changes the descriptor between two steps"(f) {
    const h = new Hand(false)
    const [writer, reader] = [new Program(h), new Program(h)]
    writer.pipe()
    writer.pipe()
    thread(h, h.task, true)
    writer.list([BUFFER, 5000], [BUFFER, 5000])
    let locks = 0
    const count = (): void => {
      h.world.meanwhile = ++locks < 2 ? count : undefined
      if (locks === 2) h.other.by.dup(h.task, 3, 1, true, false)
    }
    h.world.meanwhile = count
    f.equal("write", writer.write(1), 0)
    h.world.meanwhile = undefined
    f.equal("the descriptor changed", locks, 2)
    reader.list([BUFFER, PIPE_BYTES])
    f.equal("the pipe behind 0", reader.read(0) === 0 ? reader.moved : 0, 10_000)
    f.equal("the pipe behind 2", reader.read(2), undefined)
    f.isWhole(h)
  },
  "another thread takes the last descriptor before an open of a FIFO gets it"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    makeFifo(h.world)
    const [program, other] = [new Program(h), new Program(h)]
    const { slot } = (other.by = childOf(h, h.task, WORKER))
    thread(h, h.task, true)
    f.equal("a file", program.open("/open/a", Rights.READ), 0)
    setProcessWord(kernel, h.task.slot, P.FileLimit, 2)
    let locks = 0
    const take = (): void => {
      h.world.meanwhile = ++locks < 2 ? take : undefined
      if (locks === 2) f.equal("the last one", h.other.by.dup(h.task, 0, 1, true, false), 1)
    }
    let waits = 0
    other.onPark = () => {
      if (++waits > 1) throw new Asleep("it waits again")
      const wakes = kernel.proc(slot, P.Wake)
      h.world.meanwhile = take
      f.equal("open", program.open(FIFO, Rights.READ), Errno.MFILE)
      h.world.meanwhile = undefined
      f.isTrue("that wakes the other end", kernel.proc(slot, P.Wake) !== wakes)
    }
    // There was a reader for a moment. Linux looks for a descriptor first, so there this open doesn't fail.
    f.equal("the other end opens", other.open(FIFO, Rights.WRITE), 0)
    f.equal("a first step, and one that has no room", locks, 2)
    f.equal("a file that the thread still keeps", kernel.proc(h.task.slot, P.Uses), 0)
    const written = other.open(FIFO, Rights.WRITE, FdFlag.NONBLOCK)
    f.equal("nobody reads", written, ENXIO)
    f.isWhole(h)
  },
  "another thread puts a file in the place of the one that a read of several steps is at"(f) {
    const size = 20_000
    const reads = [
      (program: Program) => program.read(0),
      (program: Program) => program.readAt(0, 0),
    ]
    for (const read of reads) {
      const h = new Hand(false)
      const program = new Program(h)
      program.list([BUFFER, size])
      for (const [fd, byte] of [OWN, FOREIGN].entries()) {
        f.equal("open", h.open(`/open/${byte}`, { flags: Open.CREAT, write: true }), fd)
        program.fill(byte, size)
        f.equal("write", program.write(fd), 0)
        f.equal("seek", program.seekTo(fd, 0), 0)
      }
      thread(h, h.task, true)
      f.equal(
        "read",
        swappedAfterOneStep(f, h, () => read(program)),
        0,
      )
      const came = program.bytes.subarray(BUFFER, BUFFER + program.moved!)
      f.equal("bytes of the first file", count(came, OWN), size)
      f.isWhole(h)
    }
  },
  "another thread puts a file in the place of the one that is cut in several steps"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    for (const [fd, path] of ["/open/own", "/open/foreign"].entries()) {
      f.equal("open", h.open(path, { flags: Open.CREAT, write: true }), fd)
      program.list([BUFFER, 1])
      for (let at = 0; at <= STEP_LOOKS + PAGE_WORDS; at += PAGE_WORDS) {
        program.seekTo(fd, at * PAGE)
        f.equal("write", program.write(fd), 0)
      }
    }
    const size = h.look("/open/foreign").size
    thread(h, h.task, true)
    f.equal(
      "cut",
      swappedAfterOneStep(f, h, () => program.resize(0, 1)),
      0,
    )
    f.equal("the size of the first file", h.look("/open/own").size, 1)
    f.equal("the size of the other one", h.look("/open/foreign").size, size)
    f.isWhole(h)
  },
  "another file gets the name of the one that is cut in several steps"(f) {
    for (let when = 1; when <= 4; when++) renamedMeanwhile(f, when, 1, truncateTo(1))
  },
  "another file gets the name of the one that open empties in several steps"(f) {
    for (let when = 1; when <= 4; when++) renamedMeanwhile(f, when, 0, emptied)
  },
  // The thread keeps it, as on Linux. So nobody else gets its row before the call is over.
  "a file that is deleted while it is cut in several steps goes after the last one"(f) {
    const own = "/open/own"
    const meanwhile = {
      "nobody takes its name": (h: Hand) => makeOutside(h, "/open/other", LONG),
      "another file takes its name": (h: Hand) => makeOutside(h, own, LONG),
      "its program ends": ({ world, task }: Hand) => {
        world.processes.end(task.slot, 0)
        f.equal("the thread released the file at exit", world.kernel.proc(task.slot, P.Cuts), 0)
      },
    }
    for (const [what, act] of Object.entries(meanwhile)) {
      const h = new Hand(false)
      const { five, kernel, files, at } = h.world
      five.close(longFile(f, h, own))
      const row = at.inode + h.world.rowOf(own) * InodeField.WORDS
      if (!(kernel.core instanceof TimedCore)) throw new Error("no clock for the cut")
      kernel.core.afterFirstStep(() => {
        h.unlink(own)
        f.isTrue(`${what}: it goes too early`, files.w[row + InodeField.MODE] !== 0)
        act(h)
      })
      f.equal(`${what}: cut`, truncate(h, own, 1), 0)
      f.equal(`${what}: what its row has then`, files.w[row + InodeField.MODE], 0)
      f.equal(`${what}: what the thread keeps`, kernel.proc(h.task.slot, P.Cuts), 0)
      f.isWhole(h)
    }
  },
  "a truncate holds a deleted file once across three steps and frees its pages"(f) {
    const h = new Hand(false)
    const { kernel, five, at, store } = h.world
    const { core } = kernel
    if (!(core instanceof TimedCore)) throw new Error("no clock for the cut")
    const path = "/open/long"
    const free = store[Head.PAGES_LEFT]
    five.close(longFile(f, h, path, 2 * STEP_LOOKS))
    const inode = h.world.rowOf(path)
    const row = at.inode + inode * InodeField.WORDS
    const holds: number[] = []
    core.afterFirstStep(() => {
      h.unlink(path)
      holds.push(store[row + InodeField.OPENS]!)
      core.beforeTime = () => {
        core.beforeTime = undefined
        holds.push(store[row + InodeField.OPENS]!)
        f.equal("still held before the third step", kernel.proc(h.task.slot, P.Cuts), inode)
      }
    })
    f.equal("truncate", truncate(h, path, 1), 0)
    f.equal("holds after each of the first two steps", holds.join(), "1,1")
    f.equal("the row is free", store[row + InodeField.MODE], 0)
    f.equal("all pages are back", store[Head.PAGES_LEFT], free)
    f.isWhole(h)
  },
  "a file cut shorter between steps stays short"(f) {
    const h = new Hand(false)
    const own = "/open/own"
    const { five, kernel } = h.world
    five.close(longFile(f, h, own))
    if (!(kernel.core instanceof TimedCore)) throw new Error("no clock for the cut")
    kernel.core.afterFirstStep(() => makeOutside(h, own, 0))
    f.equal("cut", truncate(h, own, 1), 0)
    f.equal("size", h.look(own).size, 0)
    f.isWhole(h)
  },
  "who watches a directory hears once of a file that is cut in several steps"(f) {
    for (const when of [0, 2]) {
      const h = new Hand(false)
      const { five } = h.world
      eventsOf(h.world)
      five.close(longFile(f, h, "/open/own"))
      const watcher = new WatchProgram(h)
      const news = watcher.inotify(Flag.NONBLOCK)!
      watcher.observe(news, "/open", Change.WRITTEN)
      const moves = atLock(h, when, () => h.rename("/open/own", "/open/moved"))
      f.equal("cut", truncate(h, "/open/own", 1), 0)
      const name = moves() && when > 0 ? "moved" : "own"
      f.equal("what is told", watcher.news(news), `1:${Change.WRITTEN.toString(16)} ${name}`)
      f.isWhole(h)
    }
  },
  "a file is cut by its name when no more files can be open"(f) {
    const h = new Hand(false).with(makeWorld(false, 4 * STEP_PAGES))
    const { world, task } = h
    const own = "/open/own"
    world.five.close(longFile(f, h, own))
    const image = new Image([programOf((STEP_PAGES + 2) * PAGE, 0)])
    image.giveTo(world)
    const [short, empty] = ["/open/short", "/open/empty"]
    for (const path of [short, empty]) image.install(world, path, 0)
    do world.seat.proc = newTask(world, USERS[0]!)
    while (fillsUp(h))
    world.seat.proc = task
    f.equal("one more", h.open("/open/a"), -Errno.NFILE)
    f.equal("cut", truncate(h, own, 1), 0)
    f.equal("its size", h.look(own).size, 1)
    f.equal("longer again", truncate(h, own, 2 * PAGE), 0)
    f.equal("its size then", h.look(own).size, 2 * PAGE)
    f.equal("empty the image file", truncate(h, empty, 0), 0)
    f.equal("size after emptying", h.look(empty).size, 0)
    f.equal("no copy", image.shown, 0)
    f.equal("keep part of the image file", truncate(h, short, PAGE), 0)
    f.equal("size after cutting", h.look(short).size, PAGE)
    f.isTrue("it never brought the image", image.shown > 0)
    f.isWhole(h)
  },
  "dup2 of the same descriptor in a spawn clears only the child flag"(f) {
    const h = new Hand(false)
    const { by, calls, kernel } = h.world
    const fd = h.open("/open/a", { flags: Open.CLOEXEC })
    const child = childOf(h, h.task)
    const closes = (task: Task): number => by.call(task, "fd_cloexec", fd, ASK_CLOEXEC)
    f.equal("child before that", closes(child), 1)
    f.equal("parent before that", closes(h.task), 1)
    const same = (fd: number): number =>
      applyAction(
        calls,
        child,
        { kind: FileActionKind.DUP2, source: fd, fd },
        new Unfinished(h.task.slot),
      )
    const file = kernel.file(h.task.slot, fd)
    f.equal("same number", same(fd), 0)
    f.equal("same file", kernel.file(child.slot, fd), file)
    f.equal("child", closes(child), 0)
    f.equal("parent", closes(h.task), 1)
    f.equal("closed", same(fd + 1), -Errno.BADF)
    if (kernel.core instanceof CheckedCore)
      f.equal("both actions in Rust", kernel.core.tally.calls.close_with_exec?.taken, 2)
    f.isWhole(h)
  },
  // Not in the comparison: TypeScript keeps the file by a second handle meanwhile, so the rows have other numbers after it.
  "a file is emptied in several steps for a child"(f) {
    const [fd, path] = [1, "/open/own"]
    const h = new Hand(false)
    const { calls, five, kernel } = h.world
    five.close(longFile(f, h, path))
    const child = childOf(h, h.task)
    const oflags = LibcOpen.WRITE | (Open.TRUNC << LibcOpen.OFLAGS_SHIFT)
    const opens: FileAction = { kind: FileActionKind.OPEN, fd, path, oflags, mode: 0 }
    f.equal("the descriptor", applyAction(calls, child, opens, new Unfinished(h.task.slot)), fd)
    f.equal("the size", h.look(path).size, 0)
    f.isTrue("the child has it open", kernel.file(child.slot, fd) >= 0)
    f.equal("what the parent has there", kernel.file(h.task.slot, fd), NONE)
    f.isWhole(h)
  },
  "a file that is cut in several steps gets another name"(f) {
    for (const [cut, size] of [
      [truncateTo(1), 1],
      [emptied, 0],
    ] as const)
      for (let when = 1; when <= 4; when++) movedMeanwhile(f, when, size, cut)
  },
  "another thread puts a file in the place of the one that open empties in several steps"(f) {
    const h = new Hand(false)
    const sizeOf = (path: string): number => h.look(path).size
    h.world.five.close(longFile(f, h, "/open/own"))
    const foreign = longFile(f, h, "/open/foreign")
    f.equal("dup", h.world.by.dup(h.task, foreign, 1, false, false), 1)
    h.world.five.close(foreign)
    const size = sizeOf("/open/foreign")
    thread(h, h.task, true)
    // Linux empties a file also for somebody who only wants to read it then.
    const open = (): number => h.open("/open/own", { flags: Open.TRUNC })
    f.equal("the descriptor", swappedAfterOneStep(f, h, open), 0)
    f.equal("the size of the first file", sizeOf("/open/own"), 0)
    f.equal("the size of the other one", sizeOf("/open/foreign"), size)
    f.isWhole(h)
  },
  "a file gets other contents from the page while it is cut in several steps"(f) {
    for (const [cut, when] of [
      [truncateTo(0), 2],
      [emptied, 2],
    ] as const) {
      const h = new Hand(false)
      const { files, five } = h.world
      five.close(longFile(f, h, "/open/own"))
      const source = files.at.inode + h.look("/open/own").ino * InodeField.WORDS + InodeField.AUX
      const hasCome = atLock(h, when, () => (files.w[source] = 1))
      f.isTrue("it works", cut(h, "/open/own") >= 0)
      f.isTrue("the contents came in the middle", hasCome())
      f.equal("the contents are those of the page", files.w[source], 1)
      files.w[source] = 0
      f.isTrue("and nothing has cut them", h.look("/open/own").size > 0)
      f.isWhole(h)
    }
  },
  "stat sees what somebody else has changed in a file"(f) {
    const h = new Hand(false)
    const MODES = 0o777
    const before = h.look("/open/a").mode & MODES
    h.chmod("/open/a", before ^ 0o100)
    f.equal("its permissions", h.look("/open/a").mode & MODES, before ^ 0o100)
    f.equal("once more", h.look("/open/a").mode & MODES, before ^ 0o100)
    f.isWhole(h)
  },
  "somebody changes a file for as long as stat looks without the lock"(f) {
    const h = new Hand(false)
    const { files } = h.world
    const { ino, size } = h.look("/open/a")
    // Odd is how a change in the middle looks.
    const sequence = files.at.inode + ino * InodeField.WORDS + InodeField.SEQ
    const { w } = files
    w[sequence]!++
    let locks = 0
    h.world.meanwhile = () => {
      locks++
      w[sequence]!++
    }
    f.equal("the size of the file", h.look("/open/a").size, size)
    f.equal("times that it took the lock", locks, 1)
    f.isWhole(h)
  },
  // A reader sees all of a write or nothing. With a change for each piece it would see a part.
  "a list of pieces goes into a file as one change"(f) {
    const h = new Hand(true)
    const program = new Program(h)
    const file = h.open("/open/a", { write: true })
    const changes = h.head(Head.CHANGES)
    program.fill(OWN, 100)
    program.list([BUFFER, 100], [BUFFER, 0], [BUFFER, 5000])
    f.equal("write", program.write(file), 0)
    f.equal("its count", program.moved, 5100)
    f.equal("changes", h.head(Head.CHANGES) - changes, 1)
    f.equal("the size of the file", h.look("/open/a").size, 5100)
    program.list([BUFFER, PIPE_BYTES])
    f.equal("seek", program.seekTo(file, 0), 0)
    f.equal("read", program.read(file), 0)
    const came = program.bytes.subarray(BUFFER, BUFFER + 5100)
    f.equal("the bytes of the first piece, once for each", count(came, OWN), 200)
    f.isWhole(h)
  },
  "a program's memory grows between two calls that move the same number of bytes"(f) {
    const [FIRST, MOST] = [2, 4]
    // The part beside the program moves the first ones over the stage, and the last ones into pages that it has taken.
    const LENGTHS = [PAGE, 2 * PAGE, 5 * PAGE]
    const BESIDE = 0xee
    const limits = { initial: FIRST, maximum: MOST, shared: true }
    for (const shared of [undefined, new WebAssembly.Memory(limits)]) {
      const h = new Hand(true)
      const program = new Program(h, FIRST, shared, false, MOST)
      const memory = program.place.memory!
      const kind = shared ? "threads share it" : "it has no threads"
      // Programs whose threads share it say in a word of their own how large it is.
      const words = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)).fill(FIRST)
      if (shared) program.place.guest.bind(shared, { words, at: 0 })
      let byte = 0
      const file = h.open("/open/a", { flags: Open.CREAT, write: true })
      /** Each piece into the file, and back to where it was. Nothing beside them changes. */
      const move = (what: string, ...pieces: readonly Piece[]): void => {
        const total = pieces.reduce((sum, [, bytes]) => sum + bytes, 0)
        const all = `${kind}, ${what}, ${total} bytes`
        const filled = pieces.map((piece) => [...piece, ++byte] as const)
        program.bytes.fill(BESIDE, BUFFER)
        for (const [at, bytes, its] of filled) program.bytes.fill(its, at, at + bytes)
        const before = program.bytes.slice(BUFFER)
        program.list(...pieces)
        f.equal(`${all}: written`, [program.writeAt(file, 0), program.moved].join(), `0,${total}`)
        for (const [at, bytes] of pieces) program.bytes.fill(0, at, at + bytes)
        f.equal(`${all}: read`, [program.readAt(file, 0), program.moved].join(), `0,${total}`)
        const wrong = program.bytes.subarray(BUFFER).findIndex((its, i) => its !== before[i])
        f.equal(`${all}: the first wrong byte`, wrong, -1)
      }
      for (const bytes of LENGTHS) {
        move("before", [BUFFER, bytes])
        move("another place", [BUFFER + bytes, bytes])
      }
      for (const what of ["two pieces", "two pieces again"])
        move(what, [BUFFER, PAGE], [BUFFER + 2 * PAGE, PAGE])
      for (let pages = FIRST; pages < MOST; pages++) {
        const end = memory.buffer.byteLength
        memory.grow(1)
        words[0]!++
        for (const bytes of LENGTHS) {
          move("the same place", [BUFFER + bytes, bytes])
          move("behind the old end", [end + 100, bytes])
          move("over the old end", [end - 100, bytes])
        }
      }
      f.isWhole(h)
    }
  },
  "a read asks the disk for a page that is not here"(f) {
    const h = new Hand(true)
    const reader = new Program(h)
    const fd = h.open("/etc/passwd")
    const file = new ColdFile(h, "/etc/passwd")
    let parks = 0
    reader.onPark = () => {
      parks++
      f.isTrue("nobody has asked for the page", file.isAsked)
      f.equal("the lock meanwhile", h.world.lockHolder, 0)
      file.answer()
    }
    reader.list([BUFFER, PIPE_BUF])
    f.equal("read", reader.read(fd), 0)
    f.equal("its bytes", reader.moved, 100)
    f.equal("waits", parks, 1)
    f.equal("the question afterwards", file.state, LoadState.NONE)
    f.isWhole(h)
  },
  "the disk answers before a read is on the list of those who wait"(f) {
    for (const hasThreads of [false, true]) {
      const h = new Hand(true)
      const { kernel, at, tasks } = h.world
      const fd = h.open("/etc/passwd")
      if (hasThreads) {
        thread(h, h.task, true)
        h.task.threaded = true
      }
      const file = new ColdFile(h, "/etc/passwd")
      let answers = 0
      h.with(
        newWorker(kernel.memory, at, WORKER, tasks, () => {
          if (!file.isAsked) return
          answers++
          file.answer()
        }),
      )
      const reader = new Program(h)
      reader.onPark = () => {
        const wake = h.world.kernel.proc(h.task.slot, P.Wake)
        if (wake === h.world.kernel.parkedAt) throw new Asleep("nobody wakes it")
      }
      reader.list([BUFFER, PIPE_BUF])
      f.equal("read", reader.read(fd), 0)
      f.equal("its bytes", reader.moved, 100)
      f.equal("answers", answers, 1)
      f.equal("the question afterwards", file.state, LoadState.NONE)
      f.equal("a file that is still kept", h.world.kernel.proc(h.task.slot, P.Uses), 0)
      f.isWhole(h)
    }
  },
  "another thread changes a word when a thread waits for it, but hasn't looked yet"(f) {
    const WORD = 64
    const h = new Hand(false)
    const { kernel, at, tasks } = h.world
    const { slot } = h.task
    const memory = threadsMemory()
    const words = new Int32Array(memory.buffer)
    // It finds nobody to wake, or has asked before the thread counted as one who waits.
    const change = (): void => {
      if (kernel.proc(slot, P.Futex) === Futex.Waiting) words[WORD / 4] = 1
    }
    h.with(newWorker(kernel.memory, at, WORKER, tasks, change))
    const program = new Program(h, 1, memory)
    f.equal("the wait", program.waitAt(WORD), WaitResult.Changed)
    f.equal("the word", words[WORD / 4], 1)
    f.equal("threads that wait", kernel.proc(slot, P.Waiters), 0)
    f.isWhole(h)
  },
  "a write wakes every epoll for everything that it watches"(f) {
    const h = new Hand(false).with(makeWorld(false, CACHE_PAGES, MOST_PROCESSES))
    const [program, watching] = [new Program(h), new Watching(h)]
    const { by, kernel, words } = h.world
    program.pipe()
    const copies = Array.from({ length: MAX_WATCHES / MAX_EPOLLS }, (_, i) =>
      by.dup(h.task, 0, FIRST_COPY + i, false, false),
    )
    const lists: Int32Array[] = []
    for (let i = 0; i < MAX_EPOLLS; i++) {
      const epoll = watching.create()
      for (const fd of copies) watching.control(epoll, Ctl.ADD, fd, Ready.In)
      // Threads stay on a list when something else has woken them, so in the end each of its words has somebody.
      const list = EPOLL_BASE + i * Epoll.WORDS + Epoll.Wait
      lists.push(words.subarray(list, list + MASK_WORDS).fill(1))
    }
    program.fill(OWN)
    program.list([BUFFER, 1])
    const before = kernel.proc(h.task.slot, P.Wake)
    f.equal("write", program.write(1), 0)
    f.equal("its count", program.moved, 1)
    f.equal(
      "epolls that still have somebody",
      lists.filter((list) => list.some((word) => word !== 0)).length,
      0,
    )
    f.isTrue("the first process is woken", kernel.proc(h.task.slot, P.Wake) !== before)
    f.equal("the next write", program.write(1), 0)
    f.isWhole(h)
  },
  "a child reads on in the same open file while a long read waits for the disk"(f) {
    for (const theirs of [AREA.STAGE_BYTES, 400]) readWhileOneWaits(f, theirs)
  },
  "another process reads a file of its own while a long read waits for the disk": (f) =>
    readWhileOneWaits(f, 100, "/etc/passwd"),
  "somebody may be sending a signal while a program blocks it"(f) {
    const h = new Hand(false)
    const { kernel, tasks } = h.world
    const { words, at } = h.world
    const lock = at.base + Head.LOCK
    const INT = 1n << BigInt(Signal.INT)
    const { slot } = h.task
    let looks = 0
    // Somebody takes the lock when the module has stored the new mask and is about to look, and gives it back right after.
    const doomed = newWorker(kernel.memory, at, WORKER, tasks, () => {
      if (kernel.proc(slot, P.Blocked) === 0) return
      looks++
      if (looks === 1) words[lock] = OTHER + 1
      if (looks === 2) words[lock] = 0
    })
    h.with(doomed)
    f.equal("the old mask", h.mask(0, INT), 0n)
    f.isTrue("nobody came in between", looks > 1)
    f.equal("the mask", h.mask(0, 0n), INT)
    f.isWhole(h)
  },
  "a program without the tables hears of what it waits for"(f) {
    const h = new Hand(false)
    const { kernel, at, tasks } = h.world
    const bell = { worker: LANES, words: new Int32Array(makeBell()) }
    h.with(newWorker(kernel.memory, at, WORKER, tasks, undefined, idle, bell))
    const program = new Program(h)
    program.pipe()
    // The Worker that answers for the first one sleeps on the bell.
    const [there, elsewhere] = [childOf(h, h.task, LANES), childOf(h, h.task, OTHER)]
    const child = childOf(h, there)
    const readBy = (task: Task): void => {
      const reader = new Program(h)
      reader.list([BUFFER, PIPE_BYTES])
      as(h, task, () => reader.read(0))
    }
    const ringsOf = (act: () => void): number => {
      const before = bell.words[Bell.Rings]!
      act()
      return bell.words[Bell.Rings]! - before
    }
    const write = (): void => {
      program.list([BUFFER, 5])
      f.equal("write", program.write(1), 0)
    }
    readBy(there)
    f.equal("rings when bytes come", ringsOf(write), 1)
    f.equal(
      "rings when its child ends",
      ringsOf(() => h.world.processes.end(child.slot, 0)),
      1,
    )
    program.list([BUFFER, PIPE_BYTES])
    f.equal("what came is taken", program.read(0), 0)
    readBy(elsewhere)
    f.equal("rings for a program of another Worker", ringsOf(write), 0)
    f.isWhole(h)
  },
  "the thread that was to take a signal ends, and the others are woken for it"(f) {
    for (const isFirst of [true, false]) {
      const h = new Hand(false)
      const { kernel } = h.world
      const { slot, pid } = h.task
      const threads = [slot, thread(h, h.task, true), thread(h, h.task, true)]
      h.world.by.setSignal(h.task, Signal.INT, SignalMode.HANDLE)
      if (!isFirst) h.world.signals.changeMask(slot, MaskChange.Block, 1 << Signal.INT)
      const wakes = (): readonly number[] => threads.map((at) => kernel.proc(at, P.Wake))
      const woken = (act: () => void): readonly number[] => {
        const before = wakes()
        act()
        const after = wakes()
        return threads.filter((_, i) => after[i] !== before[i])
      }
      const [taker = slot, ...more] = woken(() => void h.world.signals.kill(pid, Signal.INT))
      f.equal("others that hear of the signal at once", more.length, 0)
      f.equal("the first one takes it", taker === slot, isFirst)
      const heard = woken(() => endProcess(kernel, taker, THREAD_OVER))
      const others = threads.slice(isFirst ? 0 : 1).filter((at) => at !== taker)
      for (const at of others) {
        f.isTrue(`thread ${threads.indexOf(at)} doesn't hear of it`, heard.includes(at))
        f.isTrue(`thread ${threads.indexOf(at)} doesn't take it`, kernel.deliverable(at))
      }
      f.isWhole(h)
    }
  },
  "somebody has chosen a thread for a signal, and it blocks that"(f) {
    const h = new Hand(false)
    const { kernel, tasks, words, at } = h.world
    const { slot } = h.task
    const lock = at.base + Head.LOCK
    const row = PROC_BASE + slot * P.WORDS
    const other = thread(h, h.task, true)
    h.world.by.setSignal(h.task, Signal.INT, SignalMode.HANDLE)
    // The other one has the lock from step `from` on, when it has seen the old mask. At step `to` it writes the signal down.
    let [step, from, to, isChosen] = [0, 0, 0, false]
    const doomed = newWorker(kernel.memory, at, WORKER, tasks, () => {
      step++
      if (step === from && words[row + P.Blocked] === 0) {
        isChosen = true
        words[lock] = OTHER + 1
      }
      if (step !== to || !isChosen) return
      words[row + P.Shared] = 1 << Signal.INT
      words[lock] = 0
    })
    h.with(doomed)
    const blockWith = (begin: number, end: number): number => {
      for (const word of [lock, row + P.Blocked, row + P.Shared]) words[word] = 0
      ;[step, from, to, isChosen] = [0, begin, end, false]
      return blockAtOnce(h, Signal.INT)
    }
    f.equal("nobody sends anything", blockWith(0, 0), 0)
    const steps = step
    let tries = 0
    for (let begin = 1; begin <= steps; begin++)
      for (let end = begin; end <= steps + 1; end++) {
        const before = kernel.proc(other, P.Wake)
        const answer = blockWith(begin, end)
        if (!isChosen) continue
        tries++
        // With the lock the signal is found, and then it is for the other thread. TypeScript only says that it needs the lock.
        const isHeard = answer === SLOW || kernel.proc(other, P.Wake) !== before
        f.isTrue(`nobody hears of it: chosen at step ${begin}, sent at step ${end}`, isHeard)
      }
    f.isTrue(`only ${tries} tries at ${steps} steps`, tries > steps)
  },
  "the next number is that of an app whose first process is gone"(f) {
    const h = new Hand(false)
    const { words } = h.world
    const app = 4711
    joinApp(h, { app })
    words[G.NextPid] = app
    words[G.PidsAgain] = 1
    f.equal("the number of a child", childOf(h, h.task).pid, app + 1)
    f.isWhole(h)
  },
  "whoever has started an app hears when its last process ends"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const [owner, first] = [childOf(h, h.task), childOf(h, h.task)]
    joinApp(h, { task: first, owner: owner.slot })
    const last = childOf(h, first)
    const before = kernel.proc(owner.slot, P.Wake)
    const heard = (): boolean => kernel.proc(owner.slot, P.Wake) !== before
    endProcess(kernel, first.slot, 0)
    f.equal("heard of the first", heard(), false)
    endProcess(kernel, last.slot, 0)
    f.equal("heard of the last", heard(), true)
    f.isWhole(h)
  },
}

/** What the TypeScript core does wrong too. It is a copy that goes when the last call is in Rust, so it stays as it is. */
const NOT_IN_TYPESCRIPT: ReadonlySet<string> = new Set([
  "another file gets the name of the one that open empties in several steps",
  "a file that is cut in several steps gets another name",
  "waitid that does not ask for ended children",
  "a list of which the pipe has room for a part",
  "the end of a long write goes into less room than it needs",
  "a handler runs while a part of a write is out",
  "a list of pieces goes into a file as one change",
  "a write wakes every epoll for everything that it watches",
  "a child reads on in the same open file while a long read waits for the disk",
])
/** These look between two steps of the module, which only the build for tests lets them do. */
const NEEDS_STEPS: ReadonlySet<string> = new Set([
  "the disk answers before a read is on the list of those who wait",
  "somebody may be sending a signal while a program blocks it",
  "another thread changes a word when a thread waits for it, but hasn't looked yet",
  "somebody has chosen a thread for a signal, and it blocks that",
  "somebody has the lock when a long read goes on",
  "a SIGPIPE handler of a process with threads writes much to another pipe",
  "another thread changes the descriptor between two steps",
  "another thread takes the last descriptor before an open of a FIFO gets it",
  "another thread puts a file in the place of the one that a read of several steps is at",
  "another thread puts a file in the place of the one that is cut in several steps",
  "another thread puts a file in the place of the one that open empties in several steps",
  "a file gets other contents from the page while it is cut in several steps",
  "somebody changes a file for as long as stat looks without the lock",
  AFTER_THREADS,
  LOST_AT_END,
])
const NEEDS_RUST: ReadonlySet<string> = new Set([
  "a file is cut by its name when no more files can be open",
  "a truncate holds a deleted file once across three steps and frees its pages",
  "a file cut shorter between steps stays short",
  "a file that is deleted while it is cut in several steps goes after the last one",
  "the disk answers before a read is on the list of those who wait",
  "somebody may be sending a signal while a program blocks it",
  "another thread changes a word when a thread waits for it, but hasn't looked yet",
  "somebody has the lock when a long read goes on",
  "a long write that threw leaves a file, and the next one goes to another pipe",
  "a SIGPIPE handler of a process with threads writes much to another pipe",
  WAIT_NOT_OVER,
  "somebody has the lock when a read comes",
  "a call waits once for a retired lock holder and then makes progress",
  "another thread changes the descriptor between two steps",
  "another thread takes the last descriptor before an open of a FIFO gets it",
  "another thread puts a file in the place of the one that a read of several steps is at",
  "another thread puts a file in the place of the one that is cut in several steps",
  "another thread puts a file in the place of the one that open empties in several steps",
  "a call that threw leaves a file, and the next one cuts a long one",
  "a file gets other contents from the page while it is cut in several steps",
  AFTER_THREADS,
  LOST_AT_END,
  "a signal has told a program to end, and then nothing stops it",
  ...Object.keys(LAST_CLOSE_CASES),
  ...Object.keys(TOLD_CASES),
  ...Object.keys(OUTSIDE_CASES),
])
/** It is about a change that TypeScript makes under the lock, and goes with that core. In Rust the two after it have its place. */
const ONLY_IN_TYPESCRIPT: ReadonlySet<string> = new Set([LOCK_NOT_GIVEN_BACK])

stopClock()
await chooseCore(chosen, coreFile)
const isLeftOut = (name: string): boolean =>
  (!isRust && (NOT_IN_TYPESCRIPT.has(name) || NEEDS_RUST.has(name))) ||
  (isRust && ONLY_IN_TYPESCRIPT.has(name)) ||
  (NEEDS_STEPS.has(name) && !answering.isStepped) ||
  (name === IS_FREE_MEANWHILE && chosen !== Core.LOADS)
await runCases(cases, isLeftOut)
