/**
 * What `stopped.ts` tries with the last use of a file that goes with it: nothing names it any more, or its names have left memory. The
 * call that closes it only puts it on a list, and what the file has is freed after that, in steps.
 */
import { orphansOf } from "../audit/handles.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import type { Stop } from "../../../../../lab/combined/core/stops.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import { DupFlag } from "../../../kernel/abi/file-calls.ts"
import { RustCore } from "../../../kernel/core/core.ts"
import type { HostCalls } from "../../../kernel/core/host-calls.ts"
import { Errno, G, Job, NONE, P, Signal, THREAD_OVER } from "../../../kernel/tables/layout.ts"
import { Head } from "../../../kernel/tables/store.ts"
import { forgetName, GONE, newWorker, opensProgram, OTHER, runsFile } from "../world.ts"
import { Flock } from "./added.ts"
import type { Case } from "./findings.ts"
import { BUFFER, Program } from "./program.ts"
import {
  chdir,
  close,
  dupTo,
  fchdir,
  flock,
  kill,
  killGroup,
  link,
  makeFarApart,
  mkdir,
  mkfifo,
  openAs,
  renumber,
  Rights,
  rmdir,
  setpgid,
  waits,
} from "./programs.ts"
import { childOf, secondThread, thread } from "./relatives.ts"
import { as } from "./stopped-sockets.ts"

const FILE = "/open/a"
const PLACE = "/open/place"
const FIFO = "/open/fifo"

/** The next descriptor is the last use of a file that nothing names. */
export function hasDeleted(h: Hand, path = FILE, flags = 0): void {
  if (h.open(path, { flags }) < 0) throw new Error(`no file: ${path}`)
  h.unlink(path)
}
/** The same for a file whose pages lie so far apart that one step doesn't get to all of them. */
export function hasLongDeleted(h: Hand): void {
  makeFarApart(h, FILE)
  hasDeleted(h)
}
/** The first descriptor is the last use of a file that has a name only on the disk, if there is one. */
function hasForgotten(h: Hand): void {
  mkdir(h, PLACE)
  link(h, FILE, `${PLACE}/other`)
  if (h.durable) forgetName(h.world, PLACE)
  hasDeleted(h)
}
/** The working directory is the last use of one that is gone. */
function worksInDeleted(h: Hand): void {
  mkdir(h, PLACE)
  chdir(h, PLACE)
  rmdir(h, PLACE)
}
/** The process that a signal ends right where somebody sends it: its first thread has left, and the other one has not begun. */
const doomed = { pid: 0 }
function hasDoomed(h: Hand): void {
  const task = childOf(h, h.task, OTHER)
  as(h, task, () => hasDeleted(h))
  thread(h, task, false)
  h.world.processes.end(task.slot, THREAD_OVER)
  doomed.pid = task.pid
}
export const LAST_CLOSES: Readonly<Record<string, Stop>> = {
  "close the last of a deleted file that takes several steps": {
    prepare: hasLongDeleted,
    call: (h) => h.world.five.close(0),
    several: true,
  },
  "close the last of a file whose names are on the disk": {
    prepare: hasForgotten,
    call: (h) => h.world.five.close(0),
    several: true,
  },
  "begin a program that a deleted file is closed for": {
    prepare: (h) => hasDeleted(h, FILE, Open.CLOEXEC),
    call: (h) => h.world.programs.prepareExec(h.task.slot),
    several: true,
  },
  "chdir out of a directory that is gone": {
    prepare: worksInDeleted,
    call: (h) => h.world.by.chdir(h.task, "/home"),
    several: true,
  },
  "a signal ends whoever has the last use of a deleted file": {
    prepare: hasDoomed,
    call: (h) => kill(h, doomed.pid, Signal.INT),
    wakes: true,
    several: true,
  },
}

const NEXT_PROGRAM = { kind: Job.Exec, module: 0, block: 0, value: 0, bytes: 0, arena: 0, from: 0 }
const NEXT_RUNS = { path: "/bin/next", args: new Uint8Array(3), name: "next" }
/** The program that runs is a file that has been deleted since. */
function runsDeleted(h: Hand): void {
  runsFile(h.world, h.task.slot)
  h.unlink("/bin/tool")
}
/** A child in that Worker has the last use of a deleted file. */
function hasLost(h: Hand): void {
  as(h, childOf(h, h.task, GONE), () => hasDeleted(h))
}
/** `Kernel.recover` makes these steps, and between them somebody else may have the lock. */
function buried(core: HostCalls): true {
  const isOver = core.bury(GONE)
  while (core.reapStep()) {}
  return isOver
}
/** What closes the last use of a deleted file. Each prepares that, and says what the module has answered. */
const CLOSES: Readonly<Record<string, (h: Hand, core: HostCalls) => unknown>> = {
  close(h, core) {
    hasDeleted(h)
    return core.close(h.task.slot, 0)
  },
  "close of a file that takes several steps"(h, core) {
    hasLongDeleted(h)
    return core.close(h.task.slot, 0)
  },
  dup2(h, core) {
    hasDeleted(h)
    h.open("/etc")
    return core.dup(h.task.slot, 1, 0, true, false)
  },
  exec(h, core) {
    hasDeleted(h, FILE, Open.CLOEXEC)
    return core.prepareExec(h.task.slot)
  },
  "a job for another Worker, with the next program"(h, core) {
    runsDeleted(h)
    return core.sendJob(h.task.slot, OTHER, NEXT_PROGRAM)
  },
  "the next program, once all threads have left"(h, core) {
    runsDeleted(h)
    thread(h, h.task, true)
    return core.replace(h.task.slot, NONE, NEXT_PROGRAM, NEXT_RUNS)
  },
  exit(h, core) {
    const child = childOf(h, h.task, OTHER)
    as(h, child, () => hasDeleted(h))
    return core.end(child.slot, 0)
  },
  "a signal that the host sends for a program"(h, core) {
    hasDoomed(h)
    return core.kill(h.task.slot, doomed.pid, Signal.INT)
  },
  "the end of everybody"(h, core) {
    hasDoomed(h)
    return core.endEverybody()
  },
  "a Worker that is told to stop"(h, core) {
    hasLost(h)
    return core.condemn(GONE)
  },
  // Until its burial it may still move the position of the file, so that stays open.
  "the burial of a Worker that was told to stop"(h, core) {
    hasLost(h)
    core.condemn(GONE)
    return buried(core)
  },
  "the burial of a Worker"(h, core) {
    hasLost(h)
    return buried(core)
  },
}
/** The same for the calls that a program makes. */
const CLOSES_OF_PROGRAMS: Readonly<Record<string, (h: Hand) => number>> = {
  close(h) {
    hasDeleted(h)
    return close(h, 0)
  },
  "close of a file that takes several steps"(h) {
    hasLongDeleted(h)
    return close(h, 0)
  },
  dup2(h) {
    hasDeleted(h)
    h.open("/etc")
    return dupTo(h, 1, 0, DupFlag.EXACT)
  },
  fd_renumber(h) {
    hasDeleted(h)
    h.open("/etc")
    return renumber(h, 1, 0)
  },
  chdir(h) {
    worksInDeleted(h)
    return chdir(h, "/home")
  },
  fchdir(h) {
    worksInDeleted(h)
    return fchdir(h, h.open("/home"))
  },
  kill(h) {
    hasDoomed(h)
    return kill(h, doomed.pid, Signal.INT)
  },
  "kill of a group"(h) {
    hasDoomed(h)
    setpgid(h, doomed.pid, doomed.pid)
    return killGroup(h, doomed.pid, Signal.INT)
  },
}
/** For `borders.ts`. */
export const LAST_CLOSE_CASES: Readonly<Record<string, Case>> = {
  "whatever closes the last use of a deleted file, Rust does it and frees the file"(f) {
    for (const [name, close] of Object.entries(CLOSES)) {
      const h = new Hand(false)
      const { core } = h.world.kernel
      if (!core) throw new Error("this needs the core in Rust")
      const answer = close(h, core)
      f.isTrue(`${name} is in Rust`, answer !== undefined)
      if (typeof answer === "number") f.equal(`${name} answers`, answer, 0)
      f.equal(`files that wait to be freed after ${name}`, h.world.store[Head.DYING]!, 0)
      f.isWhole(h)
    }
  },
  "whatever call of a program closes the last use of a deleted file, the file is free after it"(f) {
    for (const [name, close] of Object.entries(CLOSES_OF_PROGRAMS)) {
      const h = new Hand(false)
      f.equal(`${name} answers`, close(h), 0)
      f.equal(`files that wait to be freed after ${name}`, h.world.store[Head.DYING]!, 0)
      f.isWhole(h)
    }
  },
  "the last close of a deleted file with a flock wakes whoever waits for it once"(f) {
    const h = new Hand(false)
    const { kernel, files } = h.world
    const waiter = childOf(h, h.task, OTHER)
    const lock = (): number => flock(h, 0, Flock.EXCLUSIVE)
    f.equal("open", openAs(h, FILE, Rights.BOTH), 0)
    f.equal("lock", lock(), 0)
    as(h, waiter, () => {
      openAs(h, FILE, Rights.BOTH)
      waits(lock)
    })
    h.unlink(FILE)
    const before = kernel.proc(waiter.slot, P.Wake)
    f.equal("close", close(h, 0), 0)
    f.equal("times that the other one is woken", kernel.proc(waiter.slot, P.Wake) - before, 1)
    as(h, waiter, () => {
      f.equal("the other one gets the lock", lock(), 0)
      f.equal("and is the last to close it", close(h, 0), 0)
    })
    f.equal("files that wait to be freed", files.w[Head.DYING]!, 0)
    f.isWhole(h)
  },
  "nothing is open there, and Rust says so itself"(f) {
    const NOWHERE = 50
    const h = new Hand(false)
    const { core } = h.world.kernel
    const { slot } = h.task
    f.equal("close", core?.close(slot, NOWHERE), -Errno.BADF)
    f.equal("dup", core?.dup(slot, NOWHERE, 0, false, false), -Errno.BADF)
    f.equal("dup2", core?.dup(slot, NOWHERE, 1, true, false), -Errno.BADF)
    f.equal("fchdir", core?.fchdir(slot, NOWHERE), -Errno.BADF)
    f.isWhole(h)
  },
  async "a Worker is buried that has the last use of several deleted files, and all of them are free after it"(
    f,
  ) {
    const h = new Hand(false)
    const { kernel, files, at, tasks } = h.world
    hasLost(h)
    opensProgram(newWorker(kernel.memory, at, GONE, tasks), "/bin/tool", h.task)
    h.unlink("/bin/tool")
    await kernel.recover(GONE)
    f.equal("files that wait to be freed", files.w[Head.DYING]!, 0)
    f.equal("files of the lost Worker", orphansOf(files, GONE).length, 0)
    f.isWhole(h)
  },
  "a thread waits at a deleted FIFO that another one closes, and the end of its read frees it"(f) {
    const h = new Hand(false)
    const { kernel, files } = h.world
    const writer = childOf(h, h.task, OTHER)
    const reader = new Program(h)
    const other = secondThread(h)
    mkfifo(h, FIFO)
    as(h, writer, () => f.equal("open of the writer", openAs(h, FIFO, Rights.BOTH), 0))
    f.equal("open of the reader", h.open(FIFO), 0)
    h.unlink(FIFO)
    let waited = 0
    reader.onPark = () => {
      waited++
      f.equal("the close of the other thread", kernel.core?.close(other.slot, 0), 0)
      as(h, writer, () => f.equal("the close of the writer", close(h, 0), 0))
    }
    reader.list([BUFFER, 5])
    f.equal("the read", reader.read(0), 0)
    f.equal("its count", reader.moved, 0)
    f.equal("times that it waited", waited, 1)
    f.equal("files that wait to be freed", files.w[Head.DYING]!, 0)
    f.isWhole(h)
  },
  "who finds the lock taken leaves the terminals and the files that are closed to whoever has it"(
    f,
  ) {
    const h = new Hand(false)
    const { kernel, files } = h.world
    const { core } = kernel
    if (!(core instanceof RustCore)) throw new Error("this needs the core in Rust")
    const { close: closeOnly } = core.kernel
    if (typeof closeOnly !== "function") throw new Error("the module has no close")
    hasDeleted(h)
    closeOnly(core.caller(h.task.slot), 0)
    f.isTrue("a file waits to be freed", files.w[Head.DYING] !== 0)
    const { mutex } = h.other.kernel
    mutex.take()
    kernel.words[G.Notes] = 1
    kernel.awaitLock = () => {
      throw new Error("it waits for the lock")
    }
    core.lookAfter()
    f.isTrue("the file waits for whoever has the lock", files.w[Head.DYING] !== 0)
    mutex.drop()
    // Every call of the module looks for notes once it has given the lock back.
    h.other.kernel.core?.fork(h.task.slot)
    f.equal("notes that are left", kernel.words[G.Notes], 0)
    f.equal("files that wait to be freed", files.w[Head.DYING]!, 0)
    f.isWhole(h)
  },
}
