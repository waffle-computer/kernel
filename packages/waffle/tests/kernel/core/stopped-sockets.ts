/** What `stopped.ts` tries with sockets: calls and ends that are cut short at every step. */
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import type { Stop } from "../../../../../lab/combined/core/stops.ts"
import { BLOCK_BYTES, type Task } from "../core.ts"
import { OTHER } from "../world.ts"
import { close, read, socketPair, waits, write } from "./programs.ts"
import { childOf, thread } from "./relatives.ts"

const LITTLE = 100
/** Another process makes calls, and then the one that called before goes on. */
function as(h: Hand, task: Task, act: () => void): void {
  const { seat } = h.world
  const before = seat.proc
  seat.proc = task
  act()
  seat.proc = before
}
function withThread(h: Hand): void {
  thread(h, h.task, true)
  h.task.threaded = true
}
/** A pair, and another process that has both sockets too. */
function pairWithChild(h: Hand): Task {
  socketPair(h)
  return childOf(h, h.task, OTHER)
}

/** What is made in one step. */
export const SOCKET_STOPS: Readonly<Record<string, Stop>> = {
  "make a pair of sockets": { call: (h) => socketPair(h) },
  "make a pair that closes with exec and doesn't wait": { call: (h) => socketPair(h, true) },
  "write to a socket": { prepare: (h) => void socketPair(h), call: (h) => write(h, 0, LITTLE) },
  "write to a socket for somebody who waits": {
    prepare: (h) => {
      const child = pairWithChild(h)
      as(h, child, () => waits(() => read(h, 1, LITTLE)))
    },
    call: (h) => write(h, 0, LITTLE),
    wakes: true,
  },
  "write that fills a socket": {
    prepare: (h) => void socketPair(h),
    call: (h) => write(h, 0, BLOCK_BYTES),
    several: true,
  },
  "write to a socket that is full, in a thread": {
    prepare: (h) => {
      socketPair(h)
      write(h, 0, BLOCK_BYTES)
      withThread(h)
    },
    call: (h) => waits(() => write(h, 0, LITTLE)),
  },
  "read of a socket": {
    prepare: (h) => {
      socketPair(h)
      write(h, 0, LITTLE)
    },
    call: (h) => read(h, 1, LITTLE),
  },
  "read of a socket that makes room for somebody who waits": {
    prepare: (h) => {
      const child = pairWithChild(h)
      write(h, 0, BLOCK_BYTES)
      as(h, child, () => waits(() => write(h, 0, LITTLE)))
    },
    call: (h) => read(h, 1, 5000),
    wakes: true,
  },
  "read of a socket in a thread that has to wait": {
    prepare: (h) => {
      socketPair(h)
      withThread(h)
    },
    call: (h) => waits(() => read(h, 0, LITTLE)),
  },
  "read of a socket whose other side is closed with bytes in it": {
    prepare: (h) => {
      socketPair(h)
      write(h, 0, LITTLE)
      close(h, 1)
    },
    call: (h) => read(h, 0, LITTLE),
  },
  "close a socket": {
    prepare: (h) => void socketPair(h),
    call: (h) => close(h, 0),
    several: true,
  },
  "close a socket with bytes in it, for somebody who waits": {
    prepare: (h) => {
      const child = pairWithChild(h)
      write(h, 0, LITTLE)
      close(h, 0)
      as(h, child, () => {
        close(h, 1)
        waits(() => read(h, 0, LITTLE))
      })
    },
    call: (h) => close(h, 1),
    wakes: true,
    several: true,
  },
  "close the second socket of a pair": {
    prepare: (h) => {
      socketPair(h)
      write(h, 0, LITTLE)
      close(h, 0)
    },
    call: (h) => close(h, 1),
    several: true,
  },
}
/** Whoever leaves has these. */
export const SOCKET_ENDS: Readonly<Record<string, { prepare(h: Hand): void }>> = {
  "exit of the last that has a pair of sockets": {
    prepare: (h) => {
      socketPair(h)
      write(h, 0, LITTLE)
    },
  },
}
/** In TypeScript the thread keeps its open file in a change of its own, before the one that puts it on the list. */
export const SOCKETS_KEEP_FIRST: readonly string[] = [
  "write to a socket that is full, in a thread",
  "read of a socket in a thread that has to wait",
]
