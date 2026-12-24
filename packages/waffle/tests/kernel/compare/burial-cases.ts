/**
 * What the page does with a Worker that it gives up, or that is gone, and what happens to all that the Worker had. A burial takes
 * several changes in Rust. Whoever finds it cut short buries that Worker again, and `ends` in `core/stopped.ts` shows that nothing
 * is lost by that.
 */
import { BLOCK_BYTES, F, FILE_BASE, G, Job, LockKind, NONE, P, PROC_BASE } from "../core.ts"
import { GONE, newWorker, type World } from "../world.ts"
import { type Cases, childOf, lockAll, open, pipe, thread } from "./case.ts"
import type { Program } from "./program.ts"

const [SOME_PAGES, SOME_PROCESSES] = [100, 3] as const
/** The second end of the first pipe, and what is opened after it. */
const [WRITES, FILE, OWN_FILE] = [1, 2, 3] as const

const workerOf = (p: Program, number: number): World => {
  const { kernel, at, tasks } = p.world
  return newWorker(kernel.memory, at, number, tasks)
}
/** Its program has two threads, a memory, blocks, open files and a child in another Worker. It has said all that a Worker says. */
function lives(p: Program): void {
  pipe(p)
  open(p, "/open/a")
  const lost = p.fork(GONE)
  if (typeof lost === "number") throw new Error(`no child: ${lost}`)
  const world = workerOf(p, GONE)
  const theirs = p.in(world).as(lost)
  thread(theirs)
  childOf(theirs)
  open(theirs, "/open/b")
  // The locks go at once, and the files only when the Worker has stopped. The first of these is somebody else's too.
  lockAll(p, lost.slot, FILE, LockKind.FLOCK)
  for (const kind of [LockKind.PROCESS, LockKind.FLOCK]) lockAll(p, lost.slot, OWN_FILE, kind)
  const { kernel } = world
  kernel.addMemory(lost.slot, SOME_PAGES)
  if (kernel.reserve(lost.slot, 2 * BLOCK_BYTES) === NONE) throw new Error("no blocks")
  kernel.setLoad(SOME_PROCESSES)
  kernel.setActive(SOME_PROCESSES)
  kernel.needsSpare = true
  kernel.countMemory(SOME_PAGES)
  // It was waiting for a memory.
  p.world.words[G.Starving] = 1 << GONE
}
/** Its program is to begin another one, whose arguments are in the blocks. The first thread has still to leave. */
function goesOn(p: Program): void {
  pipe(p)
  const lost = p.fork(GONE)
  if (typeof lost === "number") throw new Error(`no child: ${lost}`)
  const theirs = p.in(workerOf(p, GONE)).as(lost)
  const { kernel } = theirs
  const slot = thread(theirs)
  const bytes = BLOCK_BYTES + 1
  kernel.reserve(lost.slot, 1)
  const block = kernel.reserve(lost.slot, bytes)
  if (block === NONE) throw new Error("no blocks")
  const job = { kind: Job.Exec, module: 0, block, value: 0, bytes, arena: 0, from: 0 }
  kernel.replace(slot, job, { path: "/bin/next", args: new Uint8Array(4), name: "next" })
  kernel.end(slot, 0)
}
/** It has let go of a file for the last one who had it, and was stopped before the file closed. */
function letsGo(p: Program, fd: number): void {
  const { words, kernel } = p.world
  const file = kernel.file(p.task.slot, fd)
  words[PROC_BASE + p.task.slot * P.WORDS + P.Fds + fd] = 0
  words[FILE_BASE + file * F.WORDS + F.Refs] = 0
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
  "bury a Worker that was closing files": {
    isInPieces: true,
    buries: GONE,
    prepare: (p) => [pipe(p), open(p, "/open/a"), lockAll(p, p.task.slot, FILE, LockKind.FLOCK)],
    call: (p) => {
      for (const fd of [WRITES, FILE]) letsGo(p, fd)
      return bury(p)
    },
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
