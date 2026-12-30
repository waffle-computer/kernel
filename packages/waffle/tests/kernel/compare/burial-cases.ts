/**
 * What the page does with a Worker that it gives up, or that is gone, and what happens to all that the Worker had. A burial takes
 * several changes in Rust. Whoever finds it cut short buries that Worker again, and `ends` in `core/stopped.ts` shows that nothing
 * is lost by that.
 */
import { orphansOf } from "../audit/handles.ts"
import { ALL_ROOM, giveMemory, needs, countPages, memoryCalls } from "../given-memory.ts"
import {
  BLOCK_BYTES,
  F,
  FILE_BASE,
  Job,
  NONE,
  P,
  PROC_BASE,
} from "../../../kernel/tables/layout.ts"
import { Durable, Head } from "../../../kernel/tables/store.ts"
import { LockKind } from "../../../kernel/tables/file-locks.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { GONE, newWorker, opensProgram, takesPages, WORKER, type World } from "../world.ts"
import {
  type Cases,
  childOf,
  close,
  CREATE,
  lockAll,
  open,
  pipe,
  READ_WRITE,
  thread,
  unlink,
} from "./case.ts"
import type { Program } from "./program.ts"

const [SOME_PAGES, SOME_PROCESSES] = [100, 3] as const
/** The second end of the first pipe, and what is opened after it. */
const [WRITES, FILE, OWN_FILE] = [1, 2, 3] as const

const workerOf = (p: Program, number: number): World => {
  const { kernel, at, tasks } = p.world
  return newWorker(kernel.memory, at, number, tasks)
}
/** A child of the caller in that Worker, and the caller as this child. */
function childIn(p: Program): readonly [lost: Task, theirs: Program] {
  const lost = p.fork(GONE)
  if (typeof lost === "number") throw new Error(`no child: ${lost}`)
  return [lost, p.in(workerOf(p, GONE)).as(lost)]
}
/** Its program has two threads, a memory and one that is kept for it, blocks, open files and a child in another Worker. It has said all that a Worker says. */
function lives(p: Program): void {
  pipe(p)
  open(p, "/open/a")
  const [lost, theirs] = childIn(p)
  thread(theirs)
  childOf(theirs)
  open(theirs, "/open/b", { rights: READ_WRITE })
  // The locks go at once, and the files only when the Worker has stopped. The first of these is somebody else's too.
  lockAll(p, lost, FILE, LockKind.FLOCK)
  for (const kind of [LockKind.PROCESS, LockKind.FLOCK]) lockAll(p, lost, OWN_FILE, kind)
  const { kernel } = theirs
  giveMemory(kernel, lost.slot, SOME_PAGES)
  memoryCalls(kernel).expectKept(lost.slot, needs({ pages: 2, most: SOME_PAGES }), ALL_ROOM)
  memoryCalls(kernel).madeMemory(lost.slot, 2)
  if (kernel.reserve(lost.slot, 2 * BLOCK_BYTES) === NONE) throw new Error("no blocks")
  theirs.world.jobs.setLoad(SOME_PROCESSES)
  theirs.world.jobs.setActive(SOME_PROCESSES)
  theirs.world.jobs.setSpare(true)
  countPages(kernel, SOME_PAGES)
}
/** Its program is to begin another one, whose arguments are in the blocks. The first thread has still to leave. */
function goesOn(p: Program): void {
  pipe(p)
  const [lost, theirs] = childIn(p)
  const { kernel } = theirs
  const slot = thread(theirs)
  const bytes = BLOCK_BYTES + 1
  if (kernel.reserve(lost.slot, 1) === NONE) throw new Error("no first block")
  const block = kernel.reserve(lost.slot, bytes)
  if (block === NONE) throw new Error("no blocks")
  const job = { kind: Job.Exec, module: 0, block, value: 0, bytes, arena: 0, from: 0 }
  theirs.world.programs.replace(slot, job, {
    path: "/bin/next",
    args: new Uint8Array(4),
    name: "next",
  })
  kernel.end(slot, 0)
}
/** Its program is in a call with two files, whose descriptors are closed by now. */
function usesFiles(p: Program): void {
  const [{ slot }, theirs] = childIn(p)
  const row = PROC_BASE + slot * P.WORDS
  const { words, kernel } = p.world
  for (const path of ["/open/a", "/open/b"]) open(theirs, path)
  const [first, second] = [0, 1].map((fd) => kernel.file(slot, fd) + 1)
  words[row + P.Uses] = first!
  words[row + P.UsesToo] = second!
  words.fill(0, row + P.Fds, row + P.Fds + 2)
}
/** Its program has a second thread in another Worker, and files that both can use. */
function runsElsewhereToo(p: Program): void {
  const [, theirs] = childIn(p)
  pipe(theirs)
  open(theirs, "/open/a")
  p.setProcessWord(thread(theirs), P.Worker, WORKER)
}
/** It has let go of a file for the last one who had it, and was stopped before the file closed. */
function letsGo(p: Program, fd: number): void {
  const { words, kernel } = p.world
  const file = kernel.file(p.task.slot, fd)
  words[PROC_BASE + p.task.slot * P.WORDS + P.Fds + fd] = 0
  words[FILE_BASE + file * F.WORDS + F.Refs] = 0
}
/** It was about to start a program, whose file has no name any more, and it was in the middle of a long write. */
function hasForItself(p: Program): void {
  const theirs = workerOf(p, GONE)
  // Free pages stand in another order when TypeScript puts more than one back, or a deleted file and then the pages that it held. So
  // this file is empty, and there is one free page.
  open(p, "/open/empty", CREATE)
  close(p, 0)
  opensProgram(theirs, "/open/empty")
  unlink(p, "/open/empty")
  opensProgram(theirs, "/open/b")
  // One who lives has a file for itself too, and keeps it.
  opensProgram(p.world, "/open/a")
  // A disk still waits for the page of this one, so it is the first that the write takes.
  open(p, "/open/mine", CREATE)
  p.write(0, 1)
  unlink(p, "/open/mine")
  close(p, 0)
  const hasDisk = p.world.files.w[Head.DURABLE] !== Durable.NO
  takesPages(theirs, GONE, hasDisk ? 2 : 1)
}
const bury = async (p: Program): Promise<string> => JSON.stringify(await p.kernel.recover(GONE))

export const BURIAL_CASES: Cases = {
  "tell a Worker to stop that has a program": {
    isInPieces: true,
    buries: GONE,
    prepare: lives,
    call: (p) => p.kernel.condemn(GONE),
  },
  "bury a Worker that nobody has told to stop": {
    isInPieces: true,
    buries: GONE,
    prepare: lives,
    call: bury,
  },
  "bury a Worker that was told to stop": {
    isInPieces: true,
    buries: GONE,
    prepare: (p) => [lives(p), p.kernel.condemn(GONE)],
    call: bury,
  },
  "tell a Worker to stop whose program goes on with another": {
    isInPieces: true,
    buries: GONE,
    prepare: goesOn,
    call: (p) => p.kernel.condemn(GONE),
  },
  "bury a Worker whose program goes on with another": {
    isInPieces: true,
    buries: GONE,
    prepare: goesOn,
    call: bury,
  },
  "tell a Worker to stop whose program is in a call with two files": {
    isInPieces: true,
    buries: GONE,
    prepare: usesFiles,
    call: (p) => p.kernel.condemn(GONE),
  },
  "bury a Worker whose program was in a call with two files": {
    isInPieces: true,
    buries: GONE,
    prepare: (p) => [usesFiles(p), p.kernel.condemn(GONE)],
    call: bury,
  },
  "bury the Worker of a first thread, while another thread runs on": {
    isInPieces: true,
    buries: GONE,
    prepare: (p) => [runsElsewhereToo(p), p.kernel.condemn(GONE)],
    call: bury,
  },
  "bury a Worker that was closing files": {
    isInPieces: true,
    buries: GONE,
    prepare: (p) => [pipe(p), open(p, "/open/a"), lockAll(p, p.task, FILE, LockKind.FLOCK)],
    call: (p) => {
      for (const fd of [WRITES, FILE]) letsGo(p, fd)
      return bury(p)
    },
  },
  "bury a Worker that had files and pages for itself": {
    isInPieces: true,
    buries: GONE,
    prepare: hasForItself,
    call: async (p) => [await bury(p), orphansOf(p.world.files, GONE).length].join(),
  },
  "give the number of a Worker to a new one": {
    isInPieces: true,
    buries: GONE,
    prepare: lives,
    call: async (p) => {
      await bury(p)
      await p.kernel.revive(GONE)
    },
  },
  "say that the disk Worker is gone": {
    prepare: (p) => p.kernel.waitForDisk(childOf(p).slot),
    call: (p) => p.kernel.endDiskWaits(),
  },
}
