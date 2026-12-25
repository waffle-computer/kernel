/** The page has every kind of open file that a Worker can have: it closes them for one that ends, and tells programs of changes. */
import { afterEach, beforeEach, expect, test } from "bun:test"
import {
  Access,
  auditFiles,
  Change,
  Ctl,
  Domain,
  EpollBit,
  F,
  FILE_BASE,
  FileKind,
  FileType,
  type Kernel,
  Kind,
  LockKind,
  LockMode,
  Master,
  MAX_FILES,
  NO_END,
  P,
  Ready,
  ROOT_INO,
  SocketType,
  TimerClock,
  WOULD_BLOCK,
  watchPath,
} from "../core.ts"
import { addedTo } from "../../../kernel/core-install.ts"
import { System } from "../../../kernel/page/system.ts"
import { swapGlobalWorker, useGlobalWorkerRestore } from "../../helpers/test-worker.ts"
import { newTask, newWorker, USERS, WORKER, type World } from "../world.ts"
import { PlayedLocks, PlayedWorker, playNoPrograms } from "./played.ts"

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
const CREATE = 1
const NONBLOCK = 4
const SIGNALS = 1 << 10
const LATER_MS = 60_000
const ROWS = 24
const COLUMNS = 80
const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** A system as the page starts it, and what the second of its Workers has. This thread plays that one, with one program. */
async function scene() {
  const system = await System.boot({ warm: 2, workers: 2, locks: new PlayedLocks() })
  systems.push(system)
  system.files.makeDirs(FOLDER)
  const worker = newWorker(system.memory, system.at, WORKER, [])
  worker.kernel.begin()
  const { slot } = newTask(worker.calls, USERS[0]!)
  return { system, worker, slot }
}
function open({ calls }: World, slot: number, path: string, access: number): number {
  return calls.openIn({ home: slot }, ROOT_INO, path, true, CREATE, access, NONBLOCK, MODE)
}
function watch({ kernel, files }: World, slot: number, path: string): number {
  const watches = addedTo(kernel).watches!
  const fd = watches.create(slot, true, false)
  const inotify = kernel.fileWord(kernel.file(slot, fd), F.Target)
  const add = () => watchPath(files, watches, inotify, ROOT_INO, path, Change.CREATED)
  expect(files.withNames(() => kernel.update(add))).toBe(1)
  return fd
}

/** Only Node and Bun have files in a folder of the computer. The cases of `api/node/folder` end threads that have some open. */
type InPages = Exclude<keyof typeof Kind, "FOLDER">
/** How a program gets each of them. Answers the descriptor. */
const WAYS: Readonly<Record<InPages, (worker: World, slot: number) => number>> = {
  TERMINAL({ kernel }, slot) {
    const { terminals } = addedTo(kernel)
    return kernel.update(() =>
      terminals.openPeer(slot, terminals.create(Master.PAGE, ROWS, COLUMNS), 0),
    )
  },
  MASTER: ({ kernel }, slot) => addedTo(kernel).terminals.openMaster(slot, 0, 0),
  SOCKET: ({ kernel }, slot) =>
    addedTo(kernel).sockets.open(slot, Domain.UNIX, SocketType.STREAM, true, false),
  EVENT: ({ kernel }, slot) => addedTo(kernel).events.create(slot, 1, false, true, false),
  TIMER({ kernel }, slot) {
    const { timers } = addedTo(kernel)
    const fd = timers.create(slot, TimerClock.MONOTONIC, true, false)
    timers.settime(kernel.file(slot, fd), LATER_MS, false, 0, { left: 0, period: 0 })
    return fd
  },
  SIGNAL: ({ kernel }, slot) => addedTo(kernel).signals.create(slot, SIGNALS, true, false),
  EPOLL({ kernel }, slot) {
    const { epolls, events } = addedTo(kernel)
    const epoll = epolls.create(slot, false)
    const event = events.create(slot, 1, false, true, false)
    epolls.control(slot, epoll, Ctl.ADD, event, Ready.In | EpollBit.ET, event, 0)
    return epoll
  },
  FIFO(worker, slot) {
    worker.files.node(ROOT_INO, PATH, FileType.FIFO, MODE, () => 0)
    return open(worker, slot, PATH, Access.Read)
  },
  INOTIFY: (worker, slot) => watch(worker, slot, FOLDER),
  PROCESS: ({ kernel }, slot) =>
    addedTo(kernel).processes.create(slot, kernel.proc(slot, P.Pid), false),
}

/** Everything is as if the program had never been. */
function expectClean({ kernel, files }: System): void {
  expect(kernel.mutex.holder).toBe(0)
  const isOpen = (file: number): boolean =>
    kernel.words[FILE_BASE + file * F.WORDS + F.Kind] !== FileKind.Free
  expect(Array.from({ length: MAX_FILES }, (_, file) => file).filter(isOpen)).toEqual([])
  expect(auditAll(kernel).concat(auditFiles(kernel, files))).toEqual([])
}
function auditAll(kernel: Kernel): string[] {
  const { terminals, epolls, fifos, locks, watches } = addedTo(kernel)
  return [kernel, terminals, epolls, fifos, locks, watches].flatMap((table) => table?.audit() ?? [])
}

for (const [name, way] of Object.entries(WAYS))
  test(`the page ends a Worker whose program has a file of the kind ${name} open`, async () => {
    const { system, worker, slot } = await scene()
    const fd = way(worker, slot)
    expect(fd).toBeGreaterThanOrEqual(0)
    const kind = worker.kernel.fileWord(worker.kernel.file(slot, fd), F.Kind)
    expect(Kind[kind]).toBe(name)
    await system.kill(WORKER)
    expectClean(system)
  })

test("the page ends a Worker whose program has locks on a file", async () => {
  const { system, worker, slot } = await scene()
  const { kernel } = worker
  const file = kernel.file(slot, open(worker, slot, PATH, Access.Read | Access.Write))
  const inode = worker.files.inodeOf(kernel.fileWord(file, F.Target))
  for (const kind of [LockKind.PROCESS, LockKind.FLOCK]) {
    const request = { kind, inode, mode: LockMode.WRITE, start: 0, end: NO_END }
    expect(addedTo(kernel).locks.change(slot, file, request, false)).toBe(0)
  }
  await system.kill(WORKER)
  expectClean(system)
})

test("a program that watches a folder hears of a file that the page writes there", async () => {
  const { system, worker, slot } = await scene()
  const { kernel } = worker
  const file = kernel.file(slot, watch(worker, slot, FOLDER))
  system.files.putNow(PATH, encoder.encode("text"), MODE)
  expect(system.kernel.mutex.holder).toBe(0)
  const heard = new Uint8Array(1000)
  const count = addedTo(kernel).watches!.read(slot, file, true, heard)
  expect(count).not.toBe(WOULD_BLOCK)
  expect(decoder.decode(heard.subarray(0, count))).toContain("file")
})
