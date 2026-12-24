/** The calls of `inotify` for `stopped.ts`, which ends the Worker at each of their steps. */
import { Flag } from "../../../kernel/core-ts/terminals/event-calls.ts"
import { Change } from "../../../kernel/core-ts/files/src/shared/witness.ts"
import {
  ALL_CHANGES,
  Bit,
  BLOCK_HEAD_BYTES,
  EVENT_BYTES,
  LONGEST_PATH,
} from "../../../kernel/core-ts/terminals/kernel/watches.ts"
import { BLOCK_BYTES } from "../../../kernel/core-ts/combined/kernel/layout.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import type { Stop } from "../../../../../lab/combined/core/stops.ts"
import { eventsOf } from "./eventful.ts"
import { sleeps, works } from "./event-stops.ts"
import { BUFFER } from "./program.ts"
import { childOf, thread } from "./relatives.ts"
import { WatchProgram } from "./watching-program.ts"

/** The descriptors of the cases, which open their files in this order. */
const [FIRST, SECOND, THIRD] = [0, 1, 2] as const
/** A record with a name of one byte. */
const SHORT_RECORD = EVENT_BYTES + 16
/** So many of them fill a block. */
const PER_BLOCK = Math.floor((BLOCK_BYTES - BLOCK_HEAD_BYTES) / SHORT_RECORD)

/** A program of the calling process, or of a child of it. */
function programOf(h: Hand, isOther = false): WatchProgram {
  eventsOf(h.world)
  const program = new WatchProgram(h)
  if (isOther) program.by = childOf(h, h.task)
  return program
}
/** One that watches these with its first descriptor. */
function watching(h: Hand, mask: number, ...paths: readonly string[]): WatchProgram {
  const program = programOf(h)
  works(program.inotify(Flag.NONBLOCK))
  for (const path of paths) works(program.observe(FIRST, path, mask))
  return program
}
/** Reads from the file, and so tells that it was read. */
function readsFile(program: WatchProgram, fd: number, bytes = 1): void {
  program.list([BUFFER, bytes])
  works(-program.read(fd)!)
}
/** Two files whose changes are told by turns, so that none of them is the same as the one before. */
const byTurns = (index: number): number => (index % 2 === 0 ? SECOND : THIRD)
function readsBoth(program: WatchProgram, times: number): void {
  for (let i = 0; i < times; i++) {
    works(program.seekTo(byTurns(i), 0))
    readsFile(program, byTurns(i))
  }
  for (const fd of [SECOND, THIRD]) works(program.seekTo(fd, 0))
}
function twoFiles(h: Hand): void {
  works(h.open("/open/a"), h.open("/open/b"))
}

export const watchStops: Readonly<Record<string, Stop>> = {
  "make an inotify": { call: (h) => works(programOf(h).inotify(Flag.CLOEXEC)) },
  "watch a file": {
    prepare: (h) => void watching(h, ALL_CHANGES, "/etc"),
    call: (h) => works(programOf(h).observe(FIRST, "/open/a", Change.READ)),
  },
  "watch a first file": {
    prepare: (h) => void watching(h, ALL_CHANGES),
    call: (h) => works(programOf(h).observe(FIRST, "/l2", Change.READ | Bit.ONESHOT)),
  },
  "watch a file for something else": {
    prepare: (h) => void watching(h, ALL_CHANGES, "/open/a", "/etc"),
    call: (h) => works(programOf(h).observe(FIRST, "/open/a", Change.READ)),
  },
  "watch a file no more": {
    prepare: (h) => {
      const program = watching(h, ALL_CHANGES, "/open/a", "/etc")
      works(program.epoll(), program.watch(SECOND, FIRST))
      sleeps(programOf(h, true).wait(SECOND, -1))
    },
    call: (h) => works(programOf(h).forget(FIRST, 1)),
    wakes: true,
  },
  "read a file that is watched": {
    prepare: (h) => {
      const program = watching(h, Change.READ, "/open/a")
      works(program.observe(FIRST, "/", Change.READ | Bit.RECURSIVE), h.open("/open/a"))
      works(program.inotify(), program.observe(THIRD, "/open", Change.READ | Bit.ONESHOT))
      sleeps(programOf(h, true).news(THIRD))
    },
    call: (h) => readsFile(programOf(h), SECOND, 20),
    wakes: true,
  },
  "tell of a change in the next block": {
    prepare: (h) => {
      const program = watching(h, Change.READ, "/open")
      twoFiles(h)
      readsBoth(program, PER_BLOCK)
    },
    call: (h) => readsFile(programOf(h), byTurns(PER_BLOCK)),
  },
  "read what has changed": {
    prepare: (h) => {
      const program = watching(h, Change.READ, "/open")
      twoFiles(h)
      readsBoth(program, 5)
    },
    call: (h) => {
      const program = programOf(h)
      program.list([BUFFER, 3 * SHORT_RECORD + 1])
      works(-program.read(FIRST)!)
    },
  },
  "read the last of a block": {
    prepare: (h) => {
      const program = watching(h, Change.READ, "/open")
      twoFiles(h)
      readsBoth(program, PER_BLOCK + 2)
      for (let left = PER_BLOCK - 3; left > 0;) {
        const count = Math.min(left, Math.floor(LONGEST_PATH / SHORT_RECORD))
        program.list([BUFFER, count * SHORT_RECORD])
        works(-program.read(FIRST)!)
        left -= count
      }
    },
    call: (h) => {
      const program = programOf(h)
      program.list([BUFFER, LONGEST_PATH])
      works(-program.read(FIRST)!)
    },
  },
  "read what has changed in a thread that has to wait": {
    prepare: (h) => {
      const program = programOf(h)
      works(program.inotify(), program.observe(FIRST, "/open", Change.READ))
      thread(h, h.task, true)
      h.task.threaded = true
    },
    call: (h) => {
      const program = programOf(h)
      program.list([BUFFER, LONGEST_PATH])
      sleeps(program.read(FIRST))
    },
  },
  "close an inotify with watches and news": {
    prepare: (h) => {
      const program = watching(h, Change.READ, "/open", "/open/a", "/etc")
      twoFiles(h)
      readsBoth(program, 3)
      works(program.inotify(), program.observe(THIRD + 1, "/open/a", Change.OPENED))
    },
    call: (h) => works(programOf(h).close(FIRST)),
    several: true,
  },
}
