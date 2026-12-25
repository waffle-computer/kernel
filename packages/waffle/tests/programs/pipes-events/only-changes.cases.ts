/** What a signalfd, a timer, an eventfd and a pipe tell those who want to hear only of changes. */
import { type Case, lines } from "../case.ts"

const OF_WRITERS = [
  "a byte: 1 0",
  "the last writer goes: 1 0",
  "a new one comes: 1 0",
  "and a second one: 0 0",
  "all is read, and they go: 1 0",
  "one comes, and there is nothing: 0 0",
  "it goes: 1 0",
]

const cases: readonly Case[] = [
  {
    name: "a signalfd tells each signal once to whoever wants to hear only of changes",
    script: "only-changes signals",
    out: lines(
      "nothing: 0 0",
      "a signal: 1 0",
      "the same while it waits: 0 0",
      "one for the thread: 1 0",
      "one is taken: 0 0",
      "both are taken: 0 0",
      "the next one: 1 0",
      "the mask is set again: 1 0",
      "the watch is changed: 1 0",
      "one that comes later: 1",
      "with an epoll between: 0 0",
      "a signal: 1 0",
    ),
    fails: {
      typescript: "it tells a signal again, and takes one for the thread for one for the process",
    },
  },
  {
    name: "a timer that nobody reads tells only the first time to whoever wants to hear only of changes",
    script: "only-changes timers",
    out: lines(
      "it is off: 0 0",
      "its time comes: 1",
      "it comes again: 0 0",
      "more than once: 1",
      "after a read: 1",
      "later: 0 0",
      "after a look: 1",
      "later: 0 0",
      "only once: 1",
      "later: 0 0",
      "an epoll around both: 1 0",
      "it is off again: 0 0",
    ),
    fails: { typescript: "it tells each time" },
  },
  {
    name: "whoever sleeps hears of the next time of a timer that another one has read",
    script: "only-changes read-elsewhere",
    out: lines(
      "it is read: exited with 0",
      "somebody looks: exited with 0",
      "it is read, with an epoll between: exited with 0",
    ),
    fails: { typescript: "nobody wakes it when an epoll is between" },
  },
  {
    name: "a timer counts further than 32 bits",
    script: "only-changes many-times",
    out: lines("a read alone: 1", "after a poll: 1"),
    fails: { typescript: "its count has 32 bits" },
  },
  {
    name: "an eventfd tells also a 0 to whoever wants to hear only of changes",
    script: "only-changes numbers",
    out: lines(
      "there is room: 1 0",
      "0 into nothing: 0 0",
      "1: 1 0",
      "and 0: 1 0",
      "whoever wants to write: 0 0",
      "it is taken: 1 0",
      "whoever wants to read: 0 0",
    ),
    fails: { typescript: "it tells nothing of a 0" },
  },
  {
    name: "what timerfd_settime looks at first",
    script: "only-changes refusals",
    out: lines("not open: EBADF", "an unknown flag: EINVAL", "a time that is none: EINVAL"),
    fails: { typescript: "it looks for the timer first" },
  },
  {
    name: "a pipe tells again what is left in it when there is a writer again",
    script: "only-changes writers",
    out: lines("a pipe", ...OF_WRITERS, "a FIFO", ...OF_WRITERS),
    fails: { typescript: "it tells nothing of a new writer" },
  },
]
export default cases
