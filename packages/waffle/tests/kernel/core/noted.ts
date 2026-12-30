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
import { G, P } from "../../../kernel/tables/layout.ts"
import { Head, LOCK_OWNER } from "../../../kernel/tables/store.ts"
import { LockTaken } from "../../../kernel/tables/lock.ts"
import { newWorker, OTHER, WORKER } from "../world.ts"
import { pipe, read, wait, write } from "./programs.ts"

type Prepare = (h: Hand) => void
const nothing: Prepare = () => {}
const child = (h: Hand): Task => {
  const { kernel } = h.world
  const slot = forkChild(kernel, h.task.slot)
  return makeTask(slot, kernel.proc(slot, P.Pid))
}
const CALLS: Readonly<Record<string, readonly [prepare: Prepare, call: (h: Hand) => unknown]>> = {
  open: [nothing, (h) => h.open("/etc")],
  "make a file": [nothing, (h) => h.open("/open/new-one", { flags: 1, write: true })],
  dup: [(h) => void h.open("/etc"), (h) => h.world.five.dup(0, 5, 0)],
  close: [(h) => void h.open("/etc"), (h) => h.world.five.close(0)],
  pipe: [nothing, (h) => pipe(h)],
  write: [(h) => void pipe(h), (h) => write(h, 1, 100)],
  read: [
    (h) => {
      pipe(h)
      write(h, 1, 100)
    },
    (h) => read(h, 0, 100),
  ],
  "write into a file": [(h) => void h.open("/open/a", { write: true }), (h) => write(h, 0, 5000)],
  "read at the end": [
    (h) => {
      pipe(h)
      h.world.five.close(1)
    },
    (h) => read(h, 0, 100),
  ],
  fork: [nothing, (h) => h.world.processes.fork(h.task.slot)],
  exit: [
    (h) => {
      h.world.seat.proc = child(h)
    },
    (h) => h.world.processes.end(h.task.slot, 0),
  ],
  wait: [(h) => h.world.processes.end(child(h).slot, 0), (h) => wait(h)],
  "wait in vain": [(h) => void child(h), (h) => wait(h)],
}

/**
 * What became of the lock of somebody who took it from a Worker that was told to stop. It can take it only at a pause, so in a
 * module without any the Worker gives the lock back and stops.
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
  if (!core) return []
  words[retired] = 1
  // Where it would wait for the lock, which the other one never gives back here, it throws.
  mutex.mayPark = false
  const bad: string[] = []
  const tries = { fork: () => core.fork(task.slot), exit: () => core.end(task.slot, 0) }
  for (const [name, act] of Object.entries(tries)) {
    words[lock] = owner = 0
    try {
      act()
      bad.push(`${name}: a Worker that was told to stop still changes the tables`)
    } catch (error) {
      if (!(error instanceof (owner === 0 ? Condemned : LockTaken))) throw error
    }
    if ((words[lock]! & LOCK_OWNER) !== owner)
      bad.push(`${name}: it freed a lock that was not its own: ${words[lock]}`)
  }
  return bad
}

export function noted(): PartResult {
  const bad = takenOver()
  for (const [name, [prepare, call]] of Object.entries(CALLS)) {
    const h = new Hand(false)
    const { kernel } = h.world
    prepare(h)
    const served: string[] = []
    kernel.mutex.onDropped = () => {
      if (kernel.words[G.Notes] === 0) return
      served.push(kernel.mutex.holder === 0 ? "free" : `held by ${kernel.mutex.holder}`)
      kernel.words[G.Notes] = 0
    }
    kernel.words[G.Notes] = 1
    call(h)
    // Rust looks after most notes itself. It takes the lock for that, so it must have been free.
    if (served.length === 0 && kernel.words[G.Notes] === 0) continue
    if (served.join() !== "free")
      bad.push(
        `${name}: the note was served ${served.length} times, and the lock was ${served.join() || "-"}`,
      )
  }
  return { text: `${Object.keys(CALLS).length} calls serve the page's notes`, bad }
}
