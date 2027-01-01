/** Epolls that `poll` or another epoll waits for. */
import { type Case, lines } from "../case.ts"

const OF_TIMERS =
  "a new watch: exited with 0, a timer that was off: exited with 0, an earlier time: exited with 0, a changed watch: exited with 0, one that had told once: exited with 0, an epoll with a timer: exited with 0"
const ALL_WAYS = lines(
  "epoll_wait has told the first: exited with 0, then exited with 0",
  "nobody has asked for it: exited with 0, then exited with 0",
  "it tells only changes: exited with 0, then exited with 0",
)
const cases: readonly Case[] = [
  {
    name: "a timer comes due after somebody has begun to wait for its epoll",
    script: "nested-epolls timers",
    out: lines(
      ...["epoll_wait", "poll", "an epoll around it"].map((who) => `${who}, ${OF_TIMERS}`),
    ),
  },
  {
    name: "poll waits for an epoll whose first news are gone",
    script: "nested-epolls by-poll",
    out: ALL_WAYS,
  },
  {
    name: "an epoll waits for another one whose first news are gone",
    script: "nested-epolls by-outer",
    out: ALL_WAYS,
  },
  {
    name: "poll waits for an epoll that hears of room in a pipe, twice",
    script: "nested-epolls room",
    out: lines("room: exited with 0, then exited with 0"),
  },
  {
    name: "an epoll in which only some have news left",
    script: "nested-epolls some",
    out: lines(
      "one is left: 1, and it is the last: 1",
      "the first again: exited with 0, and only that: 1 1",
    ),
  },
  {
    name: "an epoll that very many others watch",
    script: "nested-epolls too-many",
    out: lines(
      "in the end: EINVAL, but not for a few: 1",
      "in another epoll: EINVAL",
      "one is changed: taken",
      "they tell: 16, then 0",
      "one goes: taken, and another one comes: taken",
    ),
  },
  {
    name: "an epoll that wants to hear only of changes, around one that has news all the time",
    script: "nested-epolls changes",
    out: lines(
      "all news, nothing: 0 0, the first: 1 0, more: 1 0, the inner one: 1 1, after that: 0 0, more: 1 0, all are taken: 0 0, and one comes: 1 0, a new watch: 1 0, a changed one: 0 0",
      "changes, nothing: 0 0, the first: 1 0, more: 1 0, the inner one: 1 0, after that: 0 0, more: 1 0, all are taken: 0 0, and one comes: 1 0, a new watch: 1 0, a changed one: 0 0",
      "one, nothing: 0 0, the first: 1 0, more: 1 0, the inner one: 1 0, after that: 0 0, more: 0 0, all are taken: 0 0, and one comes: 0 0, a new watch: 1 0, a changed one: 1 0",
      "all news, with an epoll between, nothing: 0 0, the first: 1 0, more: 1 0, the inner one: 1 1, after that: 0 0, more: 1 0, all are taken: 0 0, and one comes: 1 0, a new watch: 1 0, a changed one: 0 0, somebody waits: exited with 0",
    ),
  },
  {
    name: "an epoll that wants to hear only of changes, around one with a pipe that is filled again and again",
    script: "nested-epolls refilled",
    out: lines(
      "a pipe, new: 1 0, a byte: 0 0, more: 0 0, the inner one: 1 1, room: 1 0, room: 1 0, the inner one: 1 1, room: 1 0",
    ),
  },
  {
    name: "small messages through a pipe are no new room, for an epoll that wants to hear only of changes",
    script: "nested-epolls messages",
    out: lines(
      `a pipe, new: 1 0, new: 1 0, new: 1 0${", above: 0 0, around: 0 0, the edge: 0 0".repeat(3)}`,
    ),
  },
  {
    name: "a watch that is changed keeps its place among those with news",
    script: "nested-epolls places",
    out: lines("in this order: 3 1 2"),
  },
  {
    name: "an epoll that wants to hear only of changes, around one with a socket that connects",
    script: "nested-epolls connects",
    out: lines("a socket, before: 1 0, connected: 1 0"),
  },
]
export default cases
