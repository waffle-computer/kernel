/**
 * Two rules of the lock that nothing else here would notice.
 *
 * The page leaves a note when somebody else has the lock, and whoever gives the lock back next has to serve it. Each call of
 * the Rust core that takes the lock must do so, after it is free.
 *
 * A Worker that was told to stop may win the lock once more, and anybody may take it from there. So before it gives the lock
 * back, it has to look whether that is still its own.
 */
import { forkChild } from "../processes.ts"
import { makeTask, type Task } from "../../../kernel/worker/task/task.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import type { PartResult } from "../../../../../lab/combined/core/parts.ts"
import { Condemned } from "../../../kernel/tables/process.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import { Errno, G, P, ProcState } from "../../../kernel/tables/layout.ts"
import { Head, LOCK_OWNER } from "../../../kernel/tables/store.ts"
import { LockTaken } from "../../../kernel/tables/lock.ts"
import { answering, newWorker, OTHER, WORKER } from "../world.ts"
import { moved, pipe, read, wait, write } from "./programs.ts"

const child = (h: Hand): Task => {
  const { kernel } = h.world
  const slot = forkChild(kernel, h.task.slot)
  return makeTask(slot, kernel.proc(slot, P.Pid))
}
const isOpen = (h: Hand, fd: number): boolean => h.world.kernel.file(h.task.slot, fd) >= 0
const sizeOf = (h: Hand, path: string): number => h.world.root.look(path).size

interface Call {
  readonly prepare?: (h: Hand) => unknown
  readonly act: (h: Hand) => unknown
  /** What it answers, 0 where nothing is said. */
  readonly answers?: number
  /** Whether it has done its work. To look may take the lock too, so this comes after all that is said about the notes. */
  readonly isDone: (h: Hand) => boolean
}
const CALLS: Readonly<Record<string, Call>> = {
  open: { act: (h) => h.open("/etc"), isDone: (h) => isOpen(h, 0) },
  "make a file": {
    act: (h) => h.open("/open/new-one", { flags: Open.CREAT, write: true }),
    isDone: (h) => isOpen(h, 0) && sizeOf(h, "/open/new-one") === 0,
  },
  dup: {
    prepare: (h) => h.open("/etc"),
    act: (h) => h.world.five.dup(0, 5, 0),
    answers: 5,
    isDone: (h) => isOpen(h, 0) && isOpen(h, 5),
  },
  close: {
    prepare: (h) => h.open("/etc"),
    act: (h) => h.world.five.close(0),
    isDone: (h) => !isOpen(h, 0),
  },
  pipe: { act: (h) => pipe(h), isDone: (h) => isOpen(h, 0) && isOpen(h, 1) },
  write: {
    prepare: (h) => pipe(h),
    act: (h) => write(h, 1, 100),
    isDone: (h) => moved(h) === 100 && read(h, 0, 200) === 0 && moved(h) === 100,
  },
  read: {
    prepare: (h) => pipe(h) || write(h, 1, 100),
    act: (h) => read(h, 0, 60),
    isDone: (h) => moved(h) === 60 && read(h, 0, 200) === 0 && moved(h) === 40,
  },
  "write into a file": {
    prepare: (h) => h.open("/open/a", { write: true }),
    act: (h) => write(h, 0, 5000),
    isDone: (h) => moved(h) === 5000 && sizeOf(h, "/open/a") === 5000,
  },
  "read at the end": {
    prepare: (h) => pipe(h) || h.world.five.close(1),
    act: (h) => read(h, 0, 100),
    isDone: (h) => moved(h) === 0,
  },
  fork: {
    act: (h) => Math.min(h.world.processes.fork(h.task.slot), 0),
    isDone: (h) => wait(h) === 0 && moved(h) === 0,
  },
  exit: {
    prepare: (h) => {
      h.world.seat.proc = child(h)
    },
    act: (h) => {
      h.world.processes.end(h.task.slot, 0)
      return 0
    },
    isDone: (h) => h.world.kernel.proc(h.task.slot, P.State) !== ProcState.Running,
  },
  wait: {
    prepare: (h) => h.world.processes.end(child(h).slot, 0),
    act: (h) => wait(h),
    isDone: (h) => moved(h) > 0 && wait(h) === -Errno.CHILD,
  },
  "wait in vain": {
    prepare: (h) => void child(h),
    act: (h) => wait(h),
    isDone: (h) => moved(h) === 0,
  },
}

/**
 * What became of the lock of somebody who took it from a Worker that was told to stop. It can take it only at a pause, so in a
 * module without any the Worker gives the lock back and stops. In one with pauses each call has to lose the lock.
 */
function takenOver(): string[] {
  const {
    world: {
      kernel: { memory, words },
      at,
      tasks,
    },
    task,
  } = new Hand(false)
  const [lock, retired] = [at.base + Head.LOCK, at.base + Head.RETIRED + WORKER + 1]
  const other = OTHER + 1
  let owner = 0
  const {
    kernel: { core, mutex },
  } = newWorker(memory, at, WORKER, tasks, () => {
    if (words[lock] === WORKER + 1) words[lock] = owner = other
  })
  if (!core) {
    if (answering.modules) throw new Error("this Worker has no Rust core")
    return []
  }
  words[retired] = 1
  // Where it would wait for the lock, which the other one never gives back here, it throws.
  mutex.mayPark = false
  const bad: string[] = []
  const [heir, Ending] = answering.isStepped ? [other, LockTaken] : [0, Condemned]
  const tries = { fork: () => core.fork(task.slot), exit: () => core.end(task.slot, 0) }
  for (const [name, act] of Object.entries(tries)) {
    words[lock] = owner = 0
    try {
      act()
      bad.push(`${name}: a Worker that was told to stop still changes the tables`)
    } catch (error) {
      if (!(error instanceof Ending)) bad.push(`${name}: not ${Ending.name}, but ${error}`)
    }
    if (owner !== heir) bad.push(`${name}: ${owner} took the lock over, and not ${heir}`)
    if ((words[lock]! & LOCK_OWNER) !== heir)
      bad.push(`${name}: the lock belongs to ${words[lock]}, and not to ${heir}`)
  }
  return bad
}

export function noted(): PartResult {
  const bad = takenOver()
  for (const [name, { prepare, act, answers = 0, isDone }] of Object.entries(CALLS)) {
    const h = new Hand(false)
    const { kernel } = h.world
    prepare?.(h)
    const served: string[] = []
    kernel.mutex.onDropped = () => {
      if (kernel.words[G.Notes] === 0) return
      served.push(kernel.mutex.holder === 0 ? "free" : `held by ${kernel.mutex.holder}`)
      kernel.words[G.Notes] = 0
    }
    kernel.words[G.Notes] = 1
    const answer = act(h)
    // Rust looks after most notes itself. It takes the lock for that, so it must have been free.
    const isServed = served.length === 0 && kernel.words[G.Notes] === 0
    if (!isServed && served.join() !== "free")
      bad.push(
        `${name}: the note was served ${served.length} times, and the lock was ${served.join() || "-"}`,
      )
    if (answer !== answers) bad.push(`${name}: it answered ${String(answer)} and not ${answers}`)
    if (!isDone(h)) bad.push(`${name}: it has not done its work`)
    bad.push(...h.wrong.map((text) => `${name}: ${text}`))
  }
  return { text: `${Object.keys(CALLS).length} calls serve the page's notes`, bad }
}
