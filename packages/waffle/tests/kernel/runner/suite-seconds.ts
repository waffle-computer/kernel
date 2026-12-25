/** How long suites take in CI, for `--share`. */
import { Engine } from "./names.ts"

/**
 * Seconds of all parts together, on average over two runs. A number that is wrong only makes one share longer than the others, and a
 * suite without one counts as an average suite. So a new suite needs no line here.
 */
const SECONDS: Readonly<Partial<Record<Engine, Readonly<Record<string, number>>>>> = {
  [Engine.WebKit]: {
    programs: 489,
    "page-calls": 445,
    "page-store": 238,
    "page-life": 141,
    tabs: 136,
    lanes: 96,
    "page-tabs": 96,
    foreign: 80,
    "memory-files": 74,
    kills: 59,
    sleepers: 53,
    faults: 52,
    "c-programs": 49,
    scripts: 46,
    threads: 31,
    abuse: 31,
    package: 27,
    clocks: 26,
    crash: 26,
    "fork-tool": 17,
    "cut-off": 13,
    terminals: 13,
    preview: 11,
    "page-places": 3,
    "no-memory": 3,
  },
  [Engine.Bun]: {
    programs: 276,
    "host-calls": 251,
    hostile: 37,
    "c-programs": 17,
    "cut-off": 11,
  },
}
/** What `--share` divides: all parts of a suite in one engine, so that a run has only what it needs built. */
export const loadOf = (suite: string, engine: Engine): string => `${suite} in ${engine}`
export const SECONDS_IN_CI: Readonly<Record<string, number>> = Object.fromEntries(
  Object.entries(SECONDS).flatMap(([engine, suites]) =>
    Object.entries(suites).map(([suite, seconds]) => [loadOf(suite, engine as Engine), seconds]),
  ),
)
