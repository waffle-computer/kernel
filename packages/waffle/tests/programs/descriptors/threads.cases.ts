/** Threads that use a number while another one puts something else there. Every line is what Linux prints. */
import { type Case, lines } from "../case.ts"

const cases: readonly Case[] = [
  {
    name: "a number that always has a file is never found closed",
    script: "swaps files",
    out: lines(
      "dup: at once 1, wrong 0",
      "F_DUPFD_CLOEXEC: at once 1, wrong 0",
      "dup2: at once 1, wrong 0",
      "F_SETFL: at once 1, wrong 0",
      "F_GETFL: at once 1, wrong 0",
      "fstat: at once 1, wrong 0",
      "lseek: at once 1, wrong 0",
      "pread: at once 1, wrong 0",
      "poll: at once 1, wrong 0",
      "write: at once 1, wrong 0",
      "each byte is there once: 1",
      "no descriptor is left over: 1",
    ),
  },
  {
    name: "the close-on-exec flag of a number that always has a file is there for every call",
    script: "swaps close-on-exec",
    out: lines("F_SETFD: at once 1, wrong 0", "F_GETFD: at once 1, wrong 0"),
    fails: {
      new: "`F_SETFD` and `F_GETFD` look without the lock, and find the number empty while `dup2` changes it",
    },
  },
  {
    name: "the name in `/dev/fd` of a number that always has a file always leads to one",
    script: "swaps names",
    out: lines(
      "open: at once 1, wrong 0",
      "stat: at once 1, wrong 0",
      "readlink: at once 1, wrong 0",
    ),
    fails: { new: "the name is gone for a moment while `dup2` changes the number" },
  },
  {
    name: "what is made in a folder that changes is made once",
    script: "swaps folders",
    out: lines(
      "openat: at once 1, wrong 0",
      "openat with O_EXCL: at once 1, wrong 0",
      "each file is there once: 1",
      "mkdirat: at once 1, wrong 0",
      "each folder is there once: 1",
      "no descriptor is left over: 1",
    ),
  },
  {
    name: "writes of two threads through one description all arrive whole",
    script: "swaps writers",
    out: lines("at once 1, lost bytes 0, torn 0"),
  },
  {
    name: "two threads never get the same number",
    script: "swaps own-numbers",
    out: lines("at once 1, mistakes: 0 and 0", "no descriptor is left over: 1"),
  },
  {
    name: "a write after the change has the position and flags of the new file",
    script: "replaced first-write",
    out: lines(
      "the other thread writes: ok",
      "the other thread writes: ok",
      "the other thread writes: ok",
      "a: 1aaa",
      "b: bb2b3",
      "the other thread writes: EBADF",
    ),
  },
  {
    name: "another thread sees the terminal that is there now",
    script: "replaced terminals",
    out: lines(
      "two terminals 1, the other thread sees the first: 1",
      "after dup2 the second: 1",
      "after close: EBADF",
    ),
  },
  {
    name: "another thread sends through the socket that is there now",
    script: "replaced sockets",
    out: lines(
      "a socket of the other thread works here: h",
      "the other thread sends: ok",
      "the first gets 1",
      "the other thread sends: ok",
      "the second gets 2, the first nothing: 1",
      "the other thread sends: EBADF",
    ),
  },
  {
    name: "a read that waits keeps its eventfd",
    script: "replaced waiting-read",
    out: lines(
      "a read of an eventfd stays with the old one: 1",
      "the next read gets 777",
      "a write goes to the new one, once: 5",
    ),
  },
  {
    name: "a new pipe at its number doesn't wake `poll`, and the old one does",
    script: "replaced waiting-poll",
    out: lines("only the old pipe wakes poll: 1", "the number has the new pipe: 2"),
  },
  {
    name: "`epoll` knows the file and not the number",
    script: "replaced epoll-member",
    out: lines(
      "a byte for the new pipe doesn't wake it: 1",
      "one for the old pipe does: 1, for 1",
      "a change for the number: ENOENT",
      "its removal: ENOENT",
      "adding it: ok",
      "then the new pipe is there: 1, for 3",
    ),
  },
  {
    name: "`epoll_wait` keeps the one that it began with",
    script: "replaced epoll-itself",
    out: lines("epoll_wait stays with the old one: 1", "the next wait asks the new one: 1, for 2"),
  },
  {
    name: "a thread uses the path-only descriptors of another",
    script: "replaced path-only",
    out: lines(
      "the other thread opens in the folder: inner",
      "and makes a folder there: ok",
      "the link: ok",
      "it leads to target",
    ),
    fails: { new: "a link that was opened path-only can not be read" },
  },
  {
    name: "a handler closes and copies descriptors while its thread does the same",
    script: "closing signals",
    out: lines("handled 200, wrong 0"),
  },
  {
    name: "a child closes and copies descriptors when another thread did so at the fork",
    script: "closing forks",
    out: lines("children that end well: 40, wrong 0"),
  },
  {
    name: "a thread that is canceled in `close` keeps nobody else from it",
    script: "closing cancels",
    out: lines("canceled 60, wrong 0"),
  },
]
export default cases
