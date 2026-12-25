/** The calls of `inotify` for `stopped.ts`, which ends the Worker at each of their steps. */
import { Open } from "../../../kernel/abi/wire.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { Flag } from "../../../kernel/core-ts/terminals/event-calls.ts"
import { DupFlag } from "../../../kernel/core-ts/combined/core/five.ts"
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
import { eventsOf, telling } from "./eventful.ts"
import { sleeps, works } from "./event-stops.ts"
import { BUFFER } from "./program.ts"
import {
  chmod,
  fchmod,
  fill,
  link,
  mkdir,
  readAt,
  rename,
  resize,
  rmdir,
  setTimes,
  setTimesOpen,
  truncate,
  unlink,
} from "./programs.ts"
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
/** Its process has a second thread, and nothing has changed yet. */
function watchInThread(h: Hand): void {
  const program = programOf(h)
  works(program.inotify(), program.observe(FIRST, "/open", Change.READ))
  thread(h, h.task, true)
  h.task.threaded = true
}
function openWatched(h: Hand): void {
  watching(h, ALL_CHANGES, "/open", "/open/a")
  works(h.open("/open/a", { write: true }))
}
const coreOf = (h: Hand): RustCore | undefined => h.world.kernel.core as RustCore | undefined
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
    prepare: watchInThread,
    call: (h) => {
      const program = programOf(h)
      program.list([BUFFER, LONGEST_PATH])
      sleeps(program.read(FIRST))
    },
  },
  // TypeScript doesn't wait for that. It only keeps the open file for a moment.
  "read no bytes in a thread that has to wait": {
    prepare: watchInThread,
    call: (h) => {
      const program = programOf(h)
      program.list([BUFFER, 0])
      const answer = program.read(FIRST)
      if (coreOf(h)) sleeps(answer)
    },
    quiet: true,
  },
  // TypeScript has one change for the descriptor and this.
  "let the page have a watcher": {
    prepare: (h) => void watching(h, ALL_CHANGES, "/open"),
    call: (h) => coreOf(h)?.watchForPage(h.task.slot, FIRST),
    quiet: true,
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
  "open a file that is watched": {
    prepare: (h) => void watching(h, ALL_CHANGES, "/open", "/open/a", "/"),
    call: (h) => works(telling(h).open("/open/a")),
  },
  "make a file where somebody watches": {
    prepare: (h) => {
      const program = watching(h, ALL_CHANGES, "/open", "/etc")
      works(program.epoll(), program.watch(SECOND, FIRST))
      sleeps(programOf(h, true).wait(SECOND, -1))
    },
    call: (h) => works(telling(h).open("/open/one", { flags: Open.CREAT, write: true })),
    wakes: true,
  },
  "empty a file that is watched": {
    prepare: (h) => void watching(h, ALL_CHANGES, "/open", "/open/a"),
    call: (h) => works(telling(h).open("/open/a", { flags: Open.TRUNC, write: true })),
  },
  "write a file that is watched": {
    prepare: (h) => {
      works(watching(h, ALL_CHANGES, "/open", "/open/a") && h.open("/open/a", { write: true }))
    },
    call: (h) => works(-fill(telling(h), SECOND, 20)),
    inPlace: true,
  },
  "read a file that is watched at a place": {
    prepare: openWatched,
    call: (h) => works(-readAt(telling(h), SECOND, 3, 20)),
  },
  "chmod a file that is watched": {
    prepare: (h) => void watching(h, ALL_CHANGES, "/etc", "/etc/passwd"),
    call: (h) => works(-chmod(telling(h), "/l2", 0o600)),
  },
  "fchmod a file that is watched": {
    prepare: openWatched,
    call: (h) => works(-fchmod(telling(h), SECOND, 0o600)),
  },
  "set the times of a file that is watched": {
    prepare: openWatched,
    call: (h) => works(-setTimes(telling(h), "/open/a")),
  },
  "set the times of an open file that is watched": {
    prepare: openWatched,
    call: (h) => works(-setTimesOpen(telling(h), SECOND)),
  },
  "cut a file that is watched": {
    prepare: openWatched,
    call: (h) => works(-truncate(telling(h), "/open/a", 1)),
  },
  "cut an open file that is watched": {
    prepare: openWatched,
    call: (h) => works(-resize(telling(h), SECOND, 1)),
  },
  "unlink a file that is open where somebody watches": {
    prepare: (h) => works(watching(h, ALL_CHANGES, "/open") && h.open("/open/a")),
    call: (h) => works(-unlink(telling(h), "/open/a")),
  },
  "write a file that has no name any more": {
    prepare: (h) => {
      works(watching(h, ALL_CHANGES, "/open") && h.open("/open/a", { write: true }))
      works(-unlink(telling(h), "/open/a"))
    },
    call: (h) => works(-fill(telling(h), SECOND, 20)),
    inPlace: true,
  },
  "close a file that is watched": {
    prepare: (h) => works(watching(h, ALL_CHANGES, "/open", "/open/a") && h.open("/open/a")),
    call: (h) => works(-programOf(h).close(SECOND)!),
    several: true,
  },
  "dup onto the last of a file that is watched": {
    prepare: (h) => {
      watching(h, ALL_CHANGES, "/open", "/open/a")
      twoFiles(h)
    },
    call: (h) => works(programOf(h).dup(THIRD, SECOND, DupFlag.EXACT)),
    several: true,
  },
  "mkdir where somebody watches": {
    prepare: (h) => void watching(h, ALL_CHANGES, "/open"),
    call: (h) => works(-mkdir(telling(h), "/open/more")),
  },
  "link a file that is watched": {
    prepare: (h) => void watching(h, ALL_CHANGES, "/open", "/open/a"),
    call: (h) => works(-link(telling(h), "/open/a", "/open/d/a2")),
  },
  "rename a file that is watched onto another one": {
    prepare: (h) => {
      const program = watching(h, ALL_CHANGES, "/open", "/open/a", "/open/b")
      works(program.inotify(), program.observe(SECOND, "/open/b", ALL_CHANGES))
    },
    call: (h) => works(-rename(telling(h), "/open/a", "/open/b")),
  },
  "unlink a file that is watched": {
    prepare: (h) => {
      const program = watching(h, ALL_CHANGES, "/open", "/open/a", "/open/b")
      works(program.inotify(), program.observe(SECOND, "/open/a", ALL_CHANGES))
    },
    call: (h) => works(-unlink(telling(h), "/open/a")),
  },
  "unlink the only file that is watched": {
    prepare: (h) => void watching(h, ALL_CHANGES, "/open/a"),
    call: (h) => works(-unlink(telling(h), "/open/a")),
  },
  "rmdir of a directory that is watched": {
    prepare: (h) => void watching(h, ALL_CHANGES, "/open", "/open/d"),
    call: (h) => works(-rmdir(telling(h), "/open/d")),
  },
}
/** The process has the last descriptors of two files, and its child watches them. */
function hasWatched(h: Hand): void {
  const program = watching(h, ALL_CHANGES, "/open", "/open/a")
  childOf(h, h.task)
  works(-program.close(FIRST)!)
  twoFiles(h)
}
interface WatchEnd {
  prepare(h: Hand): void
  call?(h: Hand): void
}
/** The end of a process whose files somebody else watches. Each close is told once, wherever the process is lost. */
export const WATCH_ENDS: Readonly<Record<string, WatchEnd>> = {
  "exit of the last that has files that are watched": { prepare: hasWatched },
  "close a file that is watched, and be lost": {
    prepare: hasWatched,
    call: (h) => works(-programOf(h).close(FIRST)!),
  },
  "copy a file onto one that is watched, and be lost": {
    prepare: hasWatched,
    call: (h) => works(programOf(h).dup(SECOND, FIRST, DupFlag.EXACT)),
  },
}
