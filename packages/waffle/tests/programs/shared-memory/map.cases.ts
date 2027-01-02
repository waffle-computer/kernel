/** One process with files mapped by `MAP_SHARED`. */
import { type Case, lines } from "../case.ts"
import { mapsFiles } from "./maps-files.ts"

const LATER = {
  new: "plain stores are seen in another copy only after a call, a barrier or an atomic",
}

const cases: readonly Case[] = [
  {
    name: "mmap: stores are in the file, and writes in memory",
    script: "map live; echo status $?",
    out: lines(
      "zeros at first: 1",
      "a store, read from the file: stored",
      "a write, seen in memory: written",
      "and one at the position: moved",
      "the last byte: z",
      "after munmap: stored written",
      "mapped once more: stored written",
      "status 0",
    ),
  },
  {
    name: "mmap: one page at two addresses",
    script: "map twice; echo status $?",
    out: lines(
      "through the second: first",
      "through the first: second",
      "without the first: second alone",
      "status 0",
    ),
  },
  {
    name: "mmap: a longer file is mapped beside the old mapping",
    script: "map grows; echo status $?",
    out: lines(
      "the old bytes: before, the new ones are zero: 1",
      "in the file: after third",
      "in the old one: after",
      "from the old one: still",
      "without it: alone",
      "status 0",
    ),
    fails: LATER,
  },
  {
    name: "mmap: a shorter file, and longer again",
    script: "map shrinks; echo status $?",
    out: lines(
      "in the file at first: goes",
      "the file is shorter: 1",
      "what stayed: stays, what went is zero: 1",
      "in the file: ....",
      "status 0",
    ),
  },
  {
    name: "mmap: after close and unlink",
    script: "map keeps; echo status $?",
    out: lines(
      "after close: closed",
      "after unlink: unlinked",
      "with nothing but the mapping: alone",
      "status 0",
    ),
  },
  {
    name: "mmap: what it refuses",
    script: "map refused; echo status $?",
    out: lines(
      "to write, with one for reading: EACCES",
      "to read, with the same: ok",
      "a private copy: ok",
      "with one that can only write: EACCES",
      "no length: EINVAL",
      "an odd place: EINVAL",
      "neither shared nor private: EINVAL",
      "no file: EBADF",
      "a folder: ENODEV",
      "a pipe: ENODEV",
      "status 0",
    ),
  },
  {
    name: "mmap: parts of a file",
    script: "map parts; echo status $?",
    out: lines("in the file: ... two three", "the other one goes on: THREE", "status 0"),
  },
  {
    name: "mmap: munmap of one half",
    script: "map halves; echo status $?",
    out: lines("the second half: ok", "in the file: ONE two", "the first half: ok", "status 0"),
  },
  {
    name: "mmap: a file that ends inside a page",
    script: "map tail; echo status $?",
    out: lines(
      "behind the end is a zero: 1",
      "the file has 10 bytes: 01234567XY",
      "munmap with the same length: ok",
      "status 0",
    ),
  },
  {
    name: "mmap: MAP_PRIVATE of a file is a copy",
    script: "map private; echo status $?",
    out: lines("it begins with: shared", "a store stays there: shared, shared", "status 0"),
  },
  {
    name: "mmap: only for reading, and still live",
    script: "map read-only; echo status $?",
    out: lines("a write: written", "a store: stored", "status 0"),
    fails: LATER,
  },
  {
    name: "mmap: msync",
    script: "map synced; echo status $?",
    out: lines(
      "MS_SYNC: ok",
      "MS_ASYNC: ok",
      "MS_INVALIDATE: ok",
      "both ways: EINVAL",
      "an odd address: EINVAL",
      "it is still there: synced, synced",
      "status 0",
    ),
  },
  {
    name: "mmap: another thread stores",
    script: "map thread; echo status $?",
    out: lines("a store of another thread: thread", "status 0"),
  },
]
export default cases.map(mapsFiles)
