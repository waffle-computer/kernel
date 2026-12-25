/** A signal that has already come for a thread runs its handler before the thread can hold it back. */
import { type Case, lines } from "../case.ts"

const WAYS = [
  { way: "ends", about: "ends" },
  { way: "blocks", about: "blocks it" },
  { way: "blocks-all", about: "blocks all signals" },
  { way: "ignores", about: "ignores it from now on" },
  { way: "suspends", about: "waits in sigsuspend without it" },
  { way: "polls", about: "waits in ppoll without it" },
  { way: "selects", about: "waits in pselect without it" },
  { way: "waits-for-events", about: "waits in epoll_pwait without it" },
] as const
const LAST = [
  { way: "exits", about: "calls _exit" },
  { way: "returns", about: "returns from main" },
  { way: "becomes-another", about: "runs another program" },
] as const
const TIMES = 20
/** By its path, because a program that looks for the next one in `PATH` makes calls before the one that counts. One that fails is the last. */
const often = (way: string): string =>
  `late=$(command -v late); for i in $(seq ${TIMES}); do $late ${way} || break; done | sort | uniq -c | tr -s ' '`

const cases: readonly Case[] = WAYS.map(({ way, about }): Case => ({
  name: `a signal has come for a thread that ${about}`,
  script: `late ${way}`,
  out: lines("late 0"),
})).concat(
  LAST.map(({ way, about }): Case => ({
    name: `a signal has come for a program that ${about}`,
    script: often(way),
    out: lines(` ${TIMES} handled`),
  })),
  [
    {
      name: "a signal has come for a thread that blocks it, and then a stop for the process",
      script: "late stops",
      out: lines("late 0"),
    },
    {
      name: "a stop has come for the process, and then a signal for a thread that blocks it",
      script: "late stops-first",
      out: lines("late 0"),
    },
    {
      name: "a handler that runs before epoll_pwait waits for events too, and each gets its own",
      script: "late events-inside",
      out: lines("wrong 0"),
    },
    {
      name: "a signal has come for the first thread, which ends before the others",
      script: often("first-ends"),
      out: lines(` ${TIMES} late 0`),
    },
    {
      name: "the thread that would take a signal ends, and one that waits takes it",
      script: "late passes-on-at-end",
      out: lines("handled 200 of 200"),
    },
    {
      name: "the thread that would take a signal blocks it, and one that waits takes it",
      script: "late passes-on",
      out: lines("handled 200 of 200"),
    },
  ],
)
export default cases
