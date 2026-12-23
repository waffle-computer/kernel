/**
 * `exec` of a program from a file that another Worker starts. The process has that file for itself until then, whatever its
 * threads do meanwhile. One thread plays all Workers, so nothing depends on time.
 */
import { expect, test } from "bun:test"
import { type ExecRequest, GONE } from "../abi/calls.ts"
import { EACCES } from "../abi/wire.ts"
import { InodeField } from "../files/src/shared/layout.ts"
import { newStat, ROOT_INO } from "../files/src/store.ts"
import { auditFiles } from "./audit.ts"
import { Undertaker } from "./burial.ts"
import { AT_CWD, makeWorld, newWorker, OTHER, USERS, WORKER, type World } from "./core/world.ts"
import { Files } from "./files.ts"
import { block, Host } from "./host.ts"
import { type JobRequest, Kernel } from "./kernel/kernel.ts"
import { Errno, F, FileKind, Job, NONE, P, PAGE_OWNER, ProcState, Signal, THREAD_OVER } from "./kernel/layout.ts"
import { Task } from "./task.ts"

const MODULE = 0
const READ = 1
const FIRST = "/open/first"
const SECOND = "/open/second"
/** Root's program: others may start it and not read it. */
const UNREADABLE = "/bin/unreadable"
/** The same the other way round, though root's own bit says that somebody may start it. */
const NOT_FOR_ALL = "/bin/not-for-all"
const PROGRAM = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])
const STRANGER = USERS.length - 1

type Starter = {
  startApart(p: Task, program: { readonly id: number }, request: ExecRequest, name: string): number
  start(slot: number, job: JobRequest): unknown
}
/** As much of a Worker's host as that needs. */
const hostOf = ({ kernel, files, calls }: World, more: object = {}): Starter =>
  Object.assign(Object.create(Host.prototype) as object, { kernel, files, calls, options: {}, counters: { execs: 0, sent: 0 }, stat: newStat(), others: new Map(), ...more }) as unknown as Starter
const exec = (world: World, task: Task, path: string): number => hostOf(world).startApart(task, { id: NONE }, { executable: path, argv: block([path]), environ: block([]) }, path)

/** A process whose first thread is in one Worker and whose second one is in another. */
function scene(who = STRANGER) {
  const here = makeWorld()
  const { kernel, files, at, tasks } = here
  const memory = kernel.words.buffer as SharedArrayBuffer
  const there = newWorker(memory, at, OTHER, tasks)
  const page = new Kernel(memory, at, PAGE_OWNER)
  const undertaker = new Undertaker(page, new Files(memory, at, PAGE_OWNER + 1))
  for (const path of [FIRST, SECOND]) files.putNow(path, PROGRAM, 0o755)
  files.putNow(UNREADABLE, PROGRAM, 0o711)
  files.putNow(NOT_FOR_ALL, PROGRAM, 0o744)
  for (const path of [UNREADABLE, NOT_FOR_ALL]) {
    files.actFor(0, 0)
    expect(files.chown(ROOT_INO, path, 0, 0)).toBe(0)
  }
  const task = tasks[who]!
  for (const each of [kernel, there.kernel]) each.addModule(MODULE, Job.Exec)
  /** The process gets a second thread, in the other Worker. */
  const second = (): Task => {
    there.kernel.begin()
    expect(kernel.spawnThread(task.slot, MODULE, 0)).toBeGreaterThan(0)
    const slot = there.kernel.nextJob()
    there.kernel.finishJob(slot)
    return new Task(slot, task.pid, task.slot, kernel.proc(slot, P.Thread))
  }
  const rowOf = (path: string): number => {
    const stat = newStat()
    files.actFor(0, 0)
    expect(files.stat(ROOT_INO, path, true, stat)).toBe(0)
    return stat.row
  }
  /** How often the file at `path` is open. */
  const opens = (path: string): number => files.w[files.at.inode + rowOf(path) * InodeField.WORDS + InodeField.OPENS]!
  /** The file that `slot` is to go on with. */
  const nextOf = (slot: number): string | undefined => {
    const file = kernel.proc(slot, P.Program) - 1
    if (file === NONE) return undefined
    expect(kernel.fileWord(file, F.Kind)).toBe(FileKind.Regular)
    const row = files.inoOf(kernel.fileWord(file, F.Object))
    return [FIRST, SECOND, UNREADABLE].find((path) => rowOf(path) === row)
  }
  const faults = (): string[] => page.audit(true).concat(auditFiles(page, files))
  return { here, there, page, undertaker, task, second, opens, nextOf, faults }
}

test("two threads start a program at once: the first one counts, and the file of the other one is closed", () => {
  const { here, there, task, second, opens, nextOf, faults } = scene()
  const other = second()
  expect([exec(there, other, FIRST), exec(here, task, SECOND)]).toEqual([GONE, GONE])
  expect([opens(FIRST), opens(SECOND)]).toEqual([1, 1])
  here.kernel.end(task.slot, here.kernel.exitOf(task.slot))
  expect([opens(FIRST), opens(SECOND)]).toEqual([1, 0])
  expect(faults()).toEqual([])
  there.kernel.end(other.slot, THREAD_OVER)
  expect(here.kernel.proc(task.slot, P.Job)).toBe(Job.Exec)
  expect(nextOf(task.slot)).toBe(FIRST)
  expect(faults()).toEqual([])
  here.kernel.closeProgram(task.slot)
  expect([opens(FIRST), opens(SECOND)]).toEqual([0, 0])
  expect(faults()).toEqual([])
})

test("another thread closes all descriptors and opens another file, and the program is still the one that was asked for", () => {
  const { here, there, task, second, opens, nextOf, faults } = scene()
  const other = second()
  expect(exec(there, other, FIRST)).toBe(GONE)
  for (let fd = here.kernel.proc(task.slot, P.FdHigh) - 1; fd >= 0; fd--) here.kernel.close(task.slot, fd)
  expect(here.calls.open(task, AT_CWD, SECOND, true, 0, READ, 0, 0)).toBe(0)
  expect(nextOf(task.slot)).toBe(FIRST)
  there.kernel.end(other.slot, THREAD_OVER)
  here.kernel.end(task.slot, here.kernel.exitOf(task.slot))
  expect(nextOf(task.slot)).toBe(FIRST)
  expect(opens(FIRST)).toBe(1)
  expect(faults()).toEqual([])
})

test("a process that is killed while its threads leave closes the file, and starts nothing", () => {
  const { here, there, page, task, second, opens, faults } = scene()
  const other = second()
  expect(exec(there, other, FIRST)).toBe(GONE)
  expect(page.kill(task.pid, Signal.KILL)).toBe(0)
  there.kernel.end(other.slot, THREAD_OVER)
  expect(opens(FIRST)).toBe(1)
  here.kernel.end(task.slot, here.kernel.exitOf(task.slot))
  expect(here.kernel.proc(task.slot, P.State)).toBe(ProcState.Free)
  expect(opens(FIRST)).toBe(0)
  expect(faults()).toEqual([])
})

for (const hasSecond of [true, false]) test(`the Worker of ${hasSecond ? "one of two threads" : "the only thread"} ends between opening the file and handing it over`, async () => {
  const { here, there, undertaker, task, second, opens, faults } = scene()
  const [world, asks, worker] = hasSecond ? [there, second(), OTHER] as const : [here, task, WORKER] as const
  world.kernel.reserve = () => {
    throw new Error("the browser has ended this Worker")
  }
  expect(() => exec(world, asks, FIRST)).toThrow("has ended")
  expect(opens(FIRST)).toBe(1)
  await undertaker.find({ number: worker, gone: Promise.resolve() })
  expect(opens(FIRST)).toBe(0)
  expect(faults()).toEqual([])
})

test("no memory for the arguments: the file is closed, and the old program goes on", () => {
  const { there, second, opens, faults } = scene()
  const other = second()
  there.kernel.reserve = () => NONE
  expect(exec(there, other, FIRST)).toBeLessThan(0)
  expect(opens(FIRST)).toBe(0)
  expect(there.kernel.proc(other.slot, P.Kill)).toBe(0)
  expect(faults()).toEqual([])
})

test("a child that is forked meanwhile does not get the file", () => {
  const { here, there, task, second, opens, nextOf, faults } = scene()
  const other = second()
  const { calls } = there
  calls.actFor(task.slot)
  expect(calls.openProgram(other.slot, ROOT_INO, FIRST)).toBe(0)
  const before = there.kernel.fork(other.slot)
  there.kernel.releaseFiles(other.slot)
  expect(exec(there, other, SECOND)).toBe(GONE)
  // The first thread has to leave now, so it gets no child any more.
  expect(here.kernel.fork(task.slot)).toBe(-Errno.AGAIN)
  expect([P.Uses, P.UsesToo, P.Program].map((word) => here.kernel.proc(before, word))).toEqual([0, 0, 0])
  here.kernel.end(before, 0)
  expect([opens(FIRST), opens(SECOND), nextOf(task.slot)]).toEqual([0, 1, SECOND])
  expect(faults()).toEqual([])
})

test("the next Worker finds no file: it ends the process, and starts nothing", () => {
  const { here, there, task, second, faults } = scene()
  const other = second()
  expect(exec(there, other, FIRST)).toBe(GONE)
  there.kernel.end(other.slot, THREAD_OVER)
  here.kernel.end(task.slot, here.kernel.exitOf(task.slot))
  const { kernel } = here
  const [taker] = [here, there].filter((world) => world.kernel.nextJob() === task.slot)
  kernel.closeProgram(task.slot)
  const ended: number[] = []
  const host = hostOf(taker!, {
    adoptTask: () => task,
    finish: ({ slot, over }: Task) => {
      ended.push(over!)
      kernel.end(slot, over!)
    },
    launch: () => {
      throw new Error("it started a program")
    },
  })
  expect(host.start(task.slot, kernel.takeJob(task.slot))).toBe(undefined)
  expect(ended.length).toBe(1)
  expect(kernel.proc(task.slot, P.State)).toBe(ProcState.Free)
  expect(faults()).toEqual([])
})

test("starting a program takes the right to execute it, not to read it", () => {
  const { there, here, task, second, opens } = scene()
  const other = second()
  expect(here.calls.open(task, AT_CWD, UNREADABLE, true, 0, READ, 0, 0)).toBe(-EACCES)
  expect(exec(there, other, NOT_FOR_ALL)).toBe(-EACCES)
  expect(here.calls.access(task, AT_CWD, NOT_FOR_ALL, 1, true)).toBe(-EACCES)
  expect(exec(there, other, UNREADABLE)).toBe(GONE)
  expect(opens(UNREADABLE)).toBe(1)
})

test("starting a program takes no descriptor", () => {
  const { there, here, task, second, nextOf, faults } = scene()
  const other = second()
  while (here.calls.open(task, AT_CWD, SECOND, true, 0, READ, 0, 0) >= 0);
  expect(exec(there, other, FIRST)).toBe(GONE)
  expect(nextOf(task.slot)).toBe(FIRST)
  expect(faults()).toEqual([])
})
