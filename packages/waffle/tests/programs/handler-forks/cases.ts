/** A signal handler that forks: whatever it has interrupted goes on, and the child does what a handler can do. */
import { type Case, lines } from "../case.ts"

const PLACES = ["loop", "pause", "read", "raise"] as const
const LIMIT_MS = 120_000
const after = (status: number, goesOn = "the program goes on rightly"): string =>
  lines(goesOn, ...[1, 2, 3].map((child) => `child ${child} exited with ${status}`))
const interrupted = (where: string, what: string, status: number, goesOn?: string): Case => ({
  name: `a handler that interrupts a ${where} forks, and the child does this: ${what}`,
  script: `in-handler ${where} ${what}`,
  out: after(status, goesOn),
  limitMs: LIMIT_MS,
})

const cases: readonly Case[] = PLACES.map((where) => interrupted(where, "exit", 7)).concat(
  interrupted("loop", "exec", 5),
  interrupted("pause", "signal", 2),
  interrupted("loop", "wait", 4),
  interrupted("loop", "fork", 13),
  interrupted("loop", "heap", 7),
  interrupted("read", "deep", 7),
  interrupted("raise", "deepest", 7),
  interrupted("loop", "vfork", 6),
  interrupted("loop", "jump", 7, "the program goes on rightly, after 3 jumps"),
  ["return", "leave"].map((what) => ({
    ...interrupted("loop", what, 8),
    fails: { new: "what the handler has interrupted is only in the parent" },
  })),
  {
    name: "a program that has broken its saved stack and forks in a handler ends, and its child too",
    script: "broken-stack",
    out: lines("all have ended"),
  },
)
export default cases
