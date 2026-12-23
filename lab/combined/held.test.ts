/**
 * What a Worker may still write after the page has told it to stop, and before the browser has done so. It must not reach a
 * process or an open file of somebody else. One thread plays all Workers, so each case happens in the same steps every time.
 */
import { expect, test } from "bun:test"
import type { ExecRequest } from "../abi/calls.ts"
import { EMFILE, ENFILE, Whence } from "../abi/wire.ts"
import { HandleField as H } from "../files/src/shared/layout.ts"
import { OpenFlag, ROOT_INO } from "../files/src/store.ts"
import { brokenRules } from "../isolation/rules.ts"
import { LockKind, LockMode, type LockRequest, Locks, NO_END } from "../terminals/kernel/locks.ts"
import { AT_CWD, makeWorld, newWorker, OTHER, type World, WORKER } from "./core/world.ts"
import { Files } from "./files.ts"
import { block, Host } from "./host.ts"
import { Condemned, Kernel, MaskChange } from "./kernel/kernel.ts"
import { Errno, F, Job, MAX_FDS, MAX_FILES, NONE, P, PAGE_OWNER, ProcState, Signal, THREAD_OVER } from "./kernel/layout.ts"
import { Task } from "./task.ts"

const MODULE = 0
const READ = 1
const READ_WRITE = 3
const APPEND = 1
const ANY_MODE = 0o666
const FILE = "/open/a"
const TOOL = "/bin/tool"
const INT = 1 << Signal.INT
/** Where the program has the masks that it gives. */
const SET_AT = 64
const TWICE = 2
const MANY = 20

/** A program in a Worker that is told to stop, and a shell in another one that goes on. */
function scene() {
  const here = makeWorld()
  const { kernel, at, tasks, files } = here
  const memory = kernel.words.buffer as SharedArrayBuffer
  const there = newWorker(memory, at, OTHER, tasks)
  const page = new Kernel(memory, at, PAGE_OWNER)
  page.handles = new Files(memory, at, PAGE_OWNER + 1)
  for (const each of [kernel, there.kernel]) {
    each.addModule(MODULE, Job.Exec)
    each.begin()
  }
  const slot = there.kernel.createHost(OTHER)
  expect(there.calls.enter(slot, ROOT_INO, "/open")).toBe(0)
  there.kernel.setProc(slot, P.IsPage, 0)
  const shell = new Task(slot, kernel.proc(slot, P.Pid))
  const program = tasks[0]!
  const open = (world: World, task: Task, path: string): number => {
    const fd = world.calls.open(task, AT_CWD, path, true, 0, READ_WRITE, 0, ANY_MODE)
    expect(fd).toBeGreaterThanOrEqual(0)
    return fd
  }
  /** The shell opens so many files that it gets every row that the end of the programs has set free. */
  const openMany = (): number[] => Array.from({ length: MANY }, () => open(there, shell, "/open/b"))
  /** The shell starts programs until none can start any more. */
  const startAll = (): Task[] => {
    const started: Task[] = []
    for (let child = there.kernel.fork(shell.slot); child >= 0; child = there.kernel.fork(shell.slot)) started.push(new Task(child, kernel.proc(child, P.Pid)))
    return started
  }
  const handleOf = (task: Task, fd: number): number => page.fileWord(page.file(task.slot, fd), F.Object)
  const flagsOf = (task: Task, fd: number): number => files.w[files.at.handle + handleOf(task, fd) * H.WORDS + H.FLAGS]!
  const faults = (): string[] => brokenRules(page, there.files)
  return { here, there, page, shell, program, open, openMany, startAll, handleOf, flagsOf, faults }
}
type Scene = ReturnType<typeof scene>

/** Runs `meanwhile` once, when a call of this Worker has found the word of the position and has not written it yet. */
function beforeStore({ files }: World, meanwhile: () => void): void {
  const inner = files as unknown as { positionAt(handle: number): number }
  const { positionAt } = inner
  let isDue = true
  inner.positionAt = (handle) => {
    const at = positionAt.call(files, handle)
    if (isDue) {
      isDue = false
      meanwhile()
    }
    return at
  }
}

// ---- The mask ----

test("the program goes on a little and holds a signal back: no other process does", async () => {
  const { here, page, program, startAll, faults } = scene()
  const { guest, five, seat } = here
  seat.proc = program
  guest.view.setInt32(SET_AT, INT >>> 1, true)
  page.condemn(WORKER)
  const others = startAll()
  expect(others.length).toBeGreaterThan(0)
  expect(others.every(({ slot }) => slot !== program.slot)).toBe(true)
  const before = others.map(({ slot }) => page.proc(slot, P.Blocked))
  expect(five.quickMask(MaskChange.Block, SET_AT, 0)).toBeLessThanOrEqual(0)
  here.kernel.setRunning(program.slot, true)
  here.kernel.setTime(program.slot, 1)
  expect(others.map(({ slot }) => page.proc(slot, P.Blocked))).toEqual(before)
  expect(others.every(({ slot }) => page.proc(slot, P.Active) === 0 && page.proc(slot, P.Cpu) === 0)).toBe(true)
  await page.recover(WORKER)
  expect(faults()).toEqual([])
  // Now the row can be somebody else's, and nothing is left in it.
  const late = startAll()
  expect(late.some(({ slot }) => slot === program.slot)).toBe(true)
  expect(late.every(({ slot }) => [P.Blocked, P.Active, P.Cpu, P.HeldBy].every((word) => page.proc(slot, word) === 0))).toBe(true)
  expect(faults()).toEqual([])
})

test("a parent hears of the end at once, and its child's row is free only when the Worker has stopped", async () => {
  const { there, page, shell, startAll, faults } = scene()
  const child = there.kernel.fork(shell.slot)
  const pid = page.proc(child, P.Pid)
  there.kernel.setProc(child, P.Worker, WORKER)
  page.condemn(WORKER)
  const out = new Int32Array(TWICE)
  expect(there.kernel.wait(shell.slot, 0, 0, false, out)).toBe(0)
  expect(out[0]).toBe(pid)
  expect(page.proc(child, P.State)).toBe(ProcState.Free)
  expect(startAll().every(({ slot }) => slot !== child)).toBe(true)
  await page.recover(WORKER)
  expect(startAll().some(({ slot }) => slot === child)).toBe(true)
  expect(faults()).toEqual([])
})

// ---- The position and the flags of an open file ----

const MOVES: Readonly<Record<string, (scene: Scene, fd: number) => number>> = {
  "reads on": ({ here, program }, fd) => here.calls.read(program, fd, new Uint8Array(100)),
  "goes to another place": ({ here, program }, fd) => here.calls.seek(program, fd, 77, Whence.SET),
}
for (const [what, move] of Object.entries(MOVES)) for (const path of [FILE, TOOL]) test(`a program ${what} in ${path} while its Worker is told to stop: a file that somebody opens then stays at its beginning`, async () => {
  const all = scene()
  const { here, there, page, shell, program, handleOf, faults } = all
  const mode = path === TOOL ? READ : READ_WRITE
  const fd = here.calls.open(program, AT_CWD, path, true, 0, mode, 0, 0)
  expect(fd).toBeGreaterThanOrEqual(0)
  const handle = handleOf(program, fd)
  let theirs: readonly number[] = []
  beforeStore(here, () => {
    page.condemn(WORKER)
    theirs = all.openMany()
  })
  // Nobody shares the file, so this takes no lock, and the program hears of its end at the next call that does.
  expect(move(all, fd)).toBeGreaterThan(0)
  expect(theirs.map((of) => there.calls.seek(shell, of, 0, Whence.CUR))).toEqual(Array.from({ length: MANY }, () => 0))
  expect(theirs.map((of) => handleOf(shell, of))).not.toContain(handle)
  await page.recover(WORKER)
  expect(faults()).toEqual([])
  expect(all.openMany().map((of) => handleOf(shell, of))).toContain(handle)
  expect(faults()).toEqual([])
})

test("a program switches appending on while its Worker is told to stop: a file that somebody opens then doesn't append", async () => {
  const { here, page, shell, program, open, openMany, flagsOf, faults } = scene()
  const fd = open(here, program, FILE)
  const { fileOf } = here.calls
  let theirs: readonly number[] = []
  here.calls.fileOf = (task, of) => {
    const file = fileOf.call(here.calls, task, of)
    page.condemn(WORKER)
    theirs = openMany()
    return file
  }
  expect(() => here.calls.setFlags(program, fd, APPEND)).toThrow(Condemned)
  expect(theirs.length).toBe(MANY)
  expect(theirs.every((of) => (flagsOf(shell, of) & OpenFlag.APPEND) === 0)).toBe(true)
  expect(theirs.every((of) => (page.fileWord(page.file(shell.slot, of), F.Flags) & APPEND) === 0)).toBe(true)
  await page.recover(WORKER)
  expect(faults()).toEqual([])
})

test("a file that a living process shares with one that was ended is shared until the Worker has stopped", async () => {
  const { here, there, page, program, open, faults } = scene()
  const fd = open(here, program, FILE)
  const child = here.kernel.fork(program.slot)
  here.kernel.setProc(child, P.Worker, OTHER)
  const file = page.file(child, fd)
  expect(page.fileWord(file, F.Refs)).toBe(2)
  page.condemn(WORKER)
  expect(page.fileWord(file, F.Refs)).toBe(2)
  expect(there.calls.read(new Task(child, page.proc(child, P.Pid)), fd, new Uint8Array(100))).toBe(100)
  await page.recover(WORKER)
  expect(page.fileWord(file, F.Refs)).toBe(1)
  expect(faults()).toEqual([])
})

test("a second thread goes on a little after its process has ended: it reads nothing in the files of the next process", async () => {
  const { here, there, page, shell, open, faults } = scene()
  const parent = there.kernel.fork(shell.slot)
  expect(there.kernel.spawnThread(parent, MODULE, 0)).toBeGreaterThan(0)
  const slot = here.kernel.nextJob()
  here.kernel.finishJob(slot)
  const thread = new Task(slot, page.proc(parent, P.Pid), parent, page.proc(slot, P.Thread))
  thread.threaded = true
  page.condemn(WORKER)
  there.kernel.end(parent, there.kernel.exitOf(parent))
  const out = new Int32Array(TWICE)
  expect(there.kernel.wait(shell.slot, 0, 0, false, out)).toBe(0)
  const next = there.kernel.fork(shell.slot)
  expect(next).toBe(parent)
  const task = new Task(next, page.proc(next, P.Pid))
  const fd = open(there, task, FILE)
  expect(() => here.calls.read(thread, fd, new Uint8Array(100))).toThrow(Condemned)
  expect(there.calls.seek(task, fd, 0, Whence.CUR)).toBe(0)
  await page.recover(WORKER)
  expect(faults()).toEqual([])
})

// ---- Locks on files ----

for (const kind of [LockKind.FLOCK, LockKind.PROCESS]) test(`a lock (${LockKind[kind]}) of a program that was ended is free at once, also when two programs had the open file`, async () => {
  const { here, there, page, shell, program, open, faults } = scene()
  const [mine, theirs] = [new Locks(here.kernel), new Locks(there.kernel)]
  const guard = new Locks(page)
  expect(guard.kernel).toBe(page)
  const fd = open(here, program, FILE)
  here.kernel.fork(program.slot)
  const other = open(there, shell, FILE)
  const inode = here.files.inoOf(page.fileWord(page.file(program.slot, fd), F.Object))
  const request: LockRequest = { kind, inode, mode: LockMode.WRITE, start: 0, end: NO_END }
  const ask = (): number => theirs.change(shell.slot, page.file(shell.slot, other), request, false)
  expect(mine.change(program.slot, page.file(program.slot, fd), request, false)).toBe(0)
  expect(ask()).toBeLessThan(0)
  page.condemn(WORKER)
  expect(ask()).toBe(0)
  await page.recover(WORKER)
  expect(theirs.change(shell.slot, page.file(shell.slot, other), { ...request, mode: LockMode.NONE }, false)).toBe(0)
  expect(faults()).toEqual([])
})

/** Another program has the same open file, and goes on after the first one was ended. Then it closes the file or ends too. */
const LAST: Readonly<Record<string, (scene: Scene, slot: number, fd: number) => void>> = {
  "closes the file": ({ there }, slot, fd) => expect(there.kernel.close(slot, fd)).toBe(0),
  "ends": ({ there }, slot) => there.kernel.end(slot, 0),
}
/** A lock of an open file, which the shell wants to have for its own one. */
function withLock(all: Scene, owner: Task, fd: number, kind: LockKind) {
  const { here, there, page, shell, open } = all
  const [mine, theirs] = [new Locks(here.kernel), new Locks(there.kernel)]
  expect(new Locks(page).kernel).toBe(page)
  const other = open(there, shell, FILE)
  const inode = here.files.inoOf(page.fileWord(page.file(owner.slot, fd), F.Object))
  const request: LockRequest = { kind, inode, mode: LockMode.WRITE, start: 0, end: NO_END }
  expect(mine.change(owner.slot, page.file(owner.slot, fd), request, false)).toBe(0)
  return (): number => theirs.change(shell.slot, page.file(shell.slot, other), request, false)
}
for (const kind of [LockKind.FLOCK, LockKind.FILE]) for (const [what, close] of Object.entries(LAST)) test(`a lock (${LockKind[kind]}) of an open file is free when the last living program ${what}, although a Worker that was told to stop still keeps the file`, async () => {
  const all = scene()
  const { here, there, page, shell, program, open, faults } = all
  const fd = open(here, program, FILE)
  const living = here.kernel.fork(program.slot)
  there.kernel.setProc(living, P.Worker, OTHER)
  const ask = withLock(all, program, fd, kind)
  page.condemn(WORKER)
  expect(ask()).toBeLessThan(0)
  close(all, living, fd)
  expect(ask()).toBe(0)
  await page.recover(WORKER)
  expect(ask()).toBe(0)
  expect(there.kernel.kill(shell.pid, 0)).toBe(0)
  expect(faults()).toEqual([])
})
for (const kind of [LockKind.FLOCK, LockKind.FILE]) test(`a lock (${LockKind[kind]}) of a program that was ended is free at once, also when a thread was in the middle of a call on the file`, async () => {
  const all = scene()
  const { here, there, page, shell, open, faults } = all
  const parent = there.kernel.fork(shell.slot)
  const task = new Task(parent, page.proc(parent, P.Pid))
  expect(there.kernel.spawnThread(parent, MODULE, 0)).toBeGreaterThan(0)
  const thread = here.kernel.nextJob()
  here.kernel.finishJob(thread)
  const fd = open(there, task, FILE)
  const ask = withLock(all, task, fd, kind)
  expect(here.kernel.useFile(thread, fd)).toBe(page.file(parent, fd))
  page.condemn(WORKER)
  there.kernel.end(parent, there.kernel.exitOf(parent))
  expect(ask()).toBe(0)
  await page.recover(WORKER)
  expect(faults()).toEqual([])
})

// ---- Everything is held back ----

test("all rows of processes are held back: a fork answers that there is none, and the page can still start a program", async () => {
  const { here, there, page, shell, program, faults } = scene()
  while (here.kernel.fork(program.slot) >= 0);
  page.condemn(WORKER)
  expect(there.kernel.fork(shell.slot)).toBe(-Errno.AGAIN)
  const mine = page.createHost(PAGE_OWNER)
  expect(mine).toBeGreaterThanOrEqual(0)
  expect(page.fork(mine)).toBeGreaterThanOrEqual(0)
  await page.recover(WORKER)
  expect(there.kernel.fork(shell.slot)).toBeGreaterThanOrEqual(0)
  expect(faults()).toEqual([])
})

test("all open files are held back: an open answers that the table is full", async () => {
  const { here, there, page, shell, program, faults } = scene()
  const { tasks } = here
  const children = Array.from({ length: Math.ceil(MAX_FILES / MAX_FDS) }, () => here.kernel.fork(program.slot))
  for (const child of children) while (here.calls.open(new Task(child, page.proc(child, P.Pid)), AT_CWD, FILE, true, 0, READ, 0, 0) >= 0);
  page.condemn(WORKER)
  /** How many the shell gets, and why it gets no more. */
  const openAll = (): readonly [number, number] => {
    for (let count = 0; ; count++) {
      const fd = there.calls.open(shell, AT_CWD, FILE, true, 0, READ, 0, 0)
      if (fd < 0) return [count, fd]
    }
  }
  // Nobody writes to the directories that the programs worked in, so those are free at once.
  expect(openAll()).toEqual([tasks.length, -ENFILE])
  await page.recover(WORKER)
  expect(openAll()).toEqual([MAX_FDS - tasks.length, -EMFILE])
  expect(faults()).toEqual([])
})

// ---- The next program of a process with several threads ----

const Leaves = { First: "the second thread leaves, then the Worker is told", Last: "the Worker is told, then the second thread leaves" } as const
type Leaves = (typeof Leaves)[keyof typeof Leaves]
const Asks = { First: "the first thread asked", Second: "the second thread asked" } as const
type Asks = (typeof Asks)[keyof typeof Asks]
const ORDERS = Object.values(Leaves).flatMap((leaves) => Object.values(Asks).map((asks) => [leaves, asks] as const))

/** A process that is to run its next program, with two threads. The first one is in the Worker that is told to stop. */
function withNext(leaves: Leaves = Leaves.Last, asks: Asks = Asks.Second) {
  const all = scene()
  const { here, there, page, program } = all
  expect(here.kernel.spawnThread(program.slot, MODULE, 0)).toBeGreaterThan(0)
  const second = there.kernel.nextJob()
  there.kernel.finishJob(second)
  const bytes = 10
  const [{ kernel }, caller] = asks === Asks.First ? [here, program.slot] : [there, second]
  kernel.changeMask(caller, MaskChange.Block, INT)
  kernel.replace(caller, { kind: Job.Exec, module: MODULE, block: kernel.reserve(caller, bytes), value: 0, bytes, arena: 0, from: NONE })
  if (leaves === Leaves.Last) page.condemn(WORKER)
  there.kernel.end(second, THREAD_OVER)
  if (leaves === Leaves.First) page.condemn(WORKER)
  return all
}
for (const [leaves, asks] of ORDERS) test(`the next program begins only when the Worker of the first thread has stopped, because it has the same row: ${leaves}, ${asks}`, async () => {
  const { page, program, faults } = withNext(leaves, asks)
  expect(page.proc(program.slot, P.Job)).toBe(Job.None)
  expect(page.proc(program.slot, P.State)).toBe(ProcState.Running)
  await page.recover(WORKER)
  expect(page.proc(program.slot, P.Job)).toBe(Job.Exec)
  expect(page.proc(program.slot, P.Blocked)).toBe(INT)
  expect(faults()).toEqual([])
})
test("the first thread ends by itself after the second one has asked for the next program: that one keeps its mask", () => {
  const { here, there, page, program, faults } = scene()
  expect(here.kernel.spawnThread(program.slot, MODULE, 0)).toBeGreaterThan(0)
  const second = there.kernel.nextJob()
  there.kernel.finishJob(second)
  there.kernel.changeMask(second, MaskChange.Block, INT)
  there.kernel.replace(second, { kind: Job.Exec, module: MODULE, block: there.kernel.reserve(second, 1), value: 0, bytes: 1, arena: 0, from: NONE })
  here.kernel.end(program.slot, THREAD_OVER)
  there.kernel.end(second, THREAD_OVER)
  expect(page.proc(program.slot, P.Job)).toBe(Job.Exec)
  expect(page.proc(program.slot, P.Blocked)).toBe(INT)
  expect(faults()).toEqual([])
})
for (const leaves of Object.values(Leaves)) for (const signal of [Signal.KILL, Signal.HUP]) test(`${Signal[signal]} ends the process that waits for that: ${leaves}`, async () => {
  const { page, program, faults } = withNext(leaves)
  expect(page.kill(program.pid, signal)).toBe(0)
  expect(page.proc(program.slot, P.State)).toBe(ProcState.Free)
  await page.recover(WORKER)
  expect(page.proc(program.slot, P.Job)).toBe(Job.None)
  expect(faults()).toEqual([])
})
test("a signal that the next program holds back waits for it", async () => {
  const { page, program, faults } = withNext()
  expect(page.kill(program.pid, Signal.INT)).toBe(0)
  await page.recover(WORKER)
  expect(page.proc(program.slot, P.Job)).toBe(Job.Exec)
  expect(page.proc(program.slot, P.Pending)).toBe(INT)
  expect(faults()).toEqual([])
})

test("two threads ask for a program at once: /proc tells of the one that starts", () => {
  const { here, there, program } = scene()
  expect(here.kernel.spawnThread(program.slot, MODULE, 0)).toBeGreaterThan(0)
  const slot = there.kernel.nextJob()
  there.kernel.finishJob(slot)
  const second = new Task(slot, program.pid, program.slot, there.kernel.proc(slot, P.Thread))
  const exec = ({ kernel, files, calls }: World, task: Task, path: string): void => {
    const host = Object.assign(Object.create(Host.prototype) as object, { kernel, files, calls, options: {}, counters: { execs: 0 } }) as unknown as {
      startApart(p: Task, program: { readonly id: number }, request: ExecRequest, name: string): number
    }
    host.startApart(task, { id: MODULE }, { executable: path, argv: block([path]), environ: block([]) }, path)
  }
  exec(there, second, "/bin/first")
  exec(here, program, "/bin/second")
  expect(there.kernel.commands.of(program.slot).path).toBe("/bin/first")
})

// ---- Other things that a Worker leaves ----

test("a Worker ends while it waits for a memory: the others keep theirs afterwards", async () => {
  const { here, there, page } = scene()
  let given = 0
  there.kernel.onStarving = () => given++
  here.kernel.onWake = () => {
    throw new Error("the browser has ended this Worker")
  }
  expect(() => here.kernel.starve(1)).toThrow("has ended")
  there.kernel.helpStarving()
  expect(given).toBe(1)
  await page.recover(WORKER)
  there.kernel.helpStarving()
  expect(given).toBe(1)
})
