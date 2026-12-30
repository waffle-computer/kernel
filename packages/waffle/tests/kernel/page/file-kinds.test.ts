/** The page has every kind of open file that a Worker can have: it closes them for one that ends, and tells programs of changes. */
import { beginWorker } from "../worker-jobs.ts"
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test"
import { FdFlag, Open, Whence } from "../../../kernel/abi/wire.ts"
import "../../../kernel/core-install.ts"
import { PageStore } from "../../../kernel/page/own/store.ts"
import { System } from "../../../kernel/page/system.ts"
import { swapGlobalWorker, useGlobalWorkerRestore } from "../../helpers/test-worker.ts"
import { Access, F, FILE_BASE, FileKind } from "../../../kernel/tables/layout.ts"
import { Change } from "../../../kernel/tables/watches.ts"
import { Ctl, EpollBit, Flag, TimerClock } from "../../../kernel/tables/events.ts"
import { Domain } from "../../../kernel/tables/sockets.ts"
import { Ioctl, PtyFlag } from "../../../kernel/tables/termios.ts"
import { Kind } from "../../../kernel/tables/kinds.ts"
import { LockMode } from "../../../kernel/tables/file-locks.ts"
import { MAX_FILES } from "../core.ts"
import { Ready } from "../../../kernel/tables/process.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { holderOf } from "../lock-keeper.ts"
import { AT_CWD, newTask, USERS, WORKER, type World } from "../world.ts"
import { workerOn } from "./beside.ts"
import { PlayedLocks, PlayedWorker, playNoPrograms } from "./played.ts"
import { Command, Flock, ProgramCalls } from "./program-calls.ts"
import { Sockets } from "./sockets.ts"
import { chosenCore } from "./systems.ts"
import { chooseForFile } from "../scene.ts"
import { auditKernel } from "../audit/kernel.ts"
import { auditFiles } from "../audit/files.ts"
import { auditFeatures } from "../audit/features.ts"

await chooseForFile(afterAll)

/** Ready as soon as it is told its number. */
class ReadyWorker extends PlayedWorker {
  override postMessage(message?: unknown): void {
    super.postMessage(message)
    queueMicrotask(() => this.onmessage?.({ data: { ready: true } }))
  }
}
useGlobalWorkerRestore(afterEach)
const systems: System[] = []
let restore = (): void => {}
beforeEach(() => {
  restore = playNoPrograms()
  swapGlobalWorker(ReadyWorker)
})
afterEach(async () => {
  for (const system of systems.splice(0)) await system.stop()
  restore()
})

const FOLDER = "/work"
const PATH = `${FOLDER}/file`
const MODE = 0o600
const SIGNALS = 1n << 9n
const LATER_S = 60n
/** The most that a request has at its address. */
const IOCTL_BYTES = 60
const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** A system as the page starts it, and a program in the second of its Workers. This thread plays that one. */
async function scene() {
  const system = await System.boot({
    ...chosenCore,
    warm: 2,
    workers: 2,
    locks: new PlayedLocks(),
  })
  systems.push(system)
  const worker = workerOn(system.memory, system.at, WORKER, [])
  beginWorker(worker.kernel)
  const task = newTask(worker, USERS[0]!)
  worker.tasks.push(task)
  worker.root.mkdir(FOLDER)
  return { system, worker, program: new Program(worker, task) }
}
class Program extends ProgramCalls {
  constructor(
    readonly worker: World,
    task: Task,
  ) {
    super(worker, task)
  }
  open(path: string, access: number): number {
    const how = Open.CREAT
    return this.worker.by.open(this.task, AT_CWD, path, true, how, access, FdFlag.NONBLOCK, MODE)
  }
  watch(path: string): number {
    const fd = this.call("inotify_init1", Flag.NONBLOCK)
    expect(this.call("inotify_add_watch", fd, path, Change.CREATED)).toBe(1)
    return fd
  }
  /** The side of a terminal that controls it. */
  openMaster(): number {
    expect(this.call("tty_openpt", PtyFlag.NOCTTY)).toBe(0)
    return this.word()
  }
}

/** Only Node and Bun have files in a folder of the computer. The cases of `api/node/folder` end threads that have some open. */
type InPages = Exclude<keyof typeof Kind, "FOLDER">
/** How a program gets each of them. Answers the descriptor. */
const WAYS: Readonly<Record<InPages, (program: Program) => number>> = {
  TERMINAL(program) {
    const master = program.openMaster()
    // The other side opens only after `unlockpt`.
    expect(program.call("tty_ioctl", master, Ioctl.TIOCSPTLCK, new Uint8Array(IOCTL_BYTES))).toBe(0)
    expect(program.call("tty_open_peer", master, 0)).toBe(0)
    return program.word()
  },
  MASTER: (program) => program.openMaster(),
  SOCKET: ({ worker, task }) => new Sockets(worker, task).open(Domain.UNIX),
  EVENT: (program) => program.call("eventfd", 1, Flag.NONBLOCK),
  TIMER(program) {
    const fd = program.call("timerfd_create", TimerClock.MONOTONIC, Flag.NONBLOCK)
    // No period, and then the first time, each in seconds and nanoseconds.
    const time = new Uint8Array(BigInt64Array.of(0n, 0n, LATER_S, 0n).buffer)
    expect(program.call("timerfd_settime", fd, 0, time, null)).toBe(0)
    return fd
  },
  SIGNAL(program) {
    const mask = new Uint8Array(BigInt64Array.of(SIGNALS).buffer)
    return program.call("signalfd", -1, mask, Flag.NONBLOCK)
  },
  EPOLL(program) {
    const epoll = program.call("epoll_create1", 0)
    const event = program.call("eventfd", 1, Flag.NONBLOCK)
    const wanted = new Uint8Array(Int32Array.of(Ready.In | EpollBit.ET, 0, event, 0).buffer)
    expect(program.call("epoll_ctl", epoll, Ctl.ADD, event, wanted)).toBe(0)
    return epoll
  },
  FIFO(program) {
    expect(program.worker.root.mkfifo(PATH, MODE)).toBe(0)
    return program.open(PATH, Access.Read)
  },
  INOTIFY: (program) => program.watch(FOLDER),
  PROCESS: (program) => program.call("pidfd_open", program.task.pid, 0),
}

/** Everything is as if the program had never been. */
function expectClean({ kernel, files }: System): void {
  expect(holderOf(kernel)).toBe(0)
  const isOpen = (file: number): boolean =>
    kernel.words[FILE_BASE + file * F.WORDS + F.Kind] !== FileKind.Free
  expect(Array.from({ length: MAX_FILES }, (_, file) => file).filter(isOpen)).toEqual([])
  expect(auditKernel(kernel).concat(auditFeatures(kernel), auditFiles(kernel, files))).toEqual([])
}
for (const [name, way] of Object.entries(WAYS))
  test(`the page ends a Worker whose program has a file of the kind ${name} open`, async () => {
    const { system, worker, program } = await scene()
    const fd = way(program)
    expect(fd).toBeGreaterThanOrEqual(0)
    const { kernel } = worker
    const kind = kernel.fileWord(kernel.file(program.task.slot, fd), F.Kind)
    expect(Kind[kind]).toBe(name)
    await system.kill(WORKER)
    expectClean(system)
  })

test("the page ends a Worker whose program has locks on a file", async () => {
  const { system, program } = await scene()
  const fd = program.open(PATH, Access.Read | Access.Write)
  expect(program.call("fd_flock", fd, Flock.EXCLUSIVE | Flock.NONBLOCK)).toBe(0)
  expect(program.call("fd_lock", fd, Command.SET, LockMode.WRITE, Whence.SET, 0, 0)).toBe(0)
  await system.kill(WORKER)
  expectClean(system)
})

test("a program that watches a folder hears of a file that the page writes there", async () => {
  const { system, worker, program } = await scene()
  const fd = program.watch(FOLDER)
  await new PageStore(system.files).contents.write(PATH, encoder.encode("text"))
  expect(holderOf(system.kernel)).toBe(0)
  const heard = new Uint8Array(1000)
  const count = worker.by.read(program.task, fd, heard)
  expect(count).toBeGreaterThan(0)
  expect(decoder.decode(heard.subarray(0, count))).toContain("file")
})
