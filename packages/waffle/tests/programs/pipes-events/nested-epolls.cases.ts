/** Epolls that `poll` or another epoll waits for. */
import { type Case, lines } from "../case.ts"

const ALL_WAYS = lines(
  "epoll_wait has told the first: exited with 0, then exited with 0",
  "nobody has asked for it: exited with 0, then exited with 0",
  "it tells only changes: exited with 0, then exited with 0",
)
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
]
export default cases
