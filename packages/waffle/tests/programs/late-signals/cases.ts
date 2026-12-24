/** A signal that has already come for a thread runs its handler before the thread can hold it back, and after a handler that holds it back. */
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
const FIRST_ENDS = 20

const cases: readonly Case[] = WAYS.map(({ way, about }): Case => ({
  name: `a signal has come for a thread that ${about}`,
  script: `late ${way}`,
  out: lines("late 0"),
})).concat([
  {
    name: "a signal has come for the first thread, which ends before the others",
    script: `for i in $(seq ${FIRST_ENDS}); do late first-ends; done | sort | uniq -c | tr -s ' '`,
    out: lines(` ${FIRST_ENDS} late 0`),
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
  {
    name: "a handler sends its own signal again and again",
    script: "again",
    out: lines("20000 runs, one after another"),
  },
])
export default cases
