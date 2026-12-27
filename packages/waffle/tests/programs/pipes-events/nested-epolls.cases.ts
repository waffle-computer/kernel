/** Epolls that `poll` or another epoll waits for. */
import { type Case, lines } from "../case.ts"

const ALL_WAYS = lines(
  "epoll_wait has told the first: exited with 0, then exited with 0",
  "nobody has asked for it: exited with 0, then exited with 0",
  "it tells only changes: exited with 0, then exited with 0",
)
const NO_MORE_NEWS = "the outer one doesn't hear of more news while the inner one has some"
const cases: readonly Case[] = [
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
    fails: { typescript: "only the core in Rust has such a limit" },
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
    fails: { typescript: NO_MORE_NEWS },
  },
  {
    name: "a watch that is changed keeps its place among those with news",
    script: "nested-epolls places",
    out: lines("in this order: 3 1 2"),
    fails: { typescript: "it goes behind the others" },
  },
  {
    name: "an epoll that wants to hear only of changes, around one with a socket that connects",
    script: "nested-epolls connects",
    out: lines("a socket, before: 1 0, connected: 1 0"),
    fails: { typescript: NO_MORE_NEWS },
  },
]
export default cases
