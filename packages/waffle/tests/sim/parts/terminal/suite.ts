/** Programs that share a terminal with somebody who types, a shell that changes its settings, and a page that ends their Workers. */
import { join } from "node:path"
import { type Dice, ThreadProperty, type ThreadSuite } from "../../engine.ts"
import { Flush } from "../../../../kernel/tables/termios.ts"
import { Signal } from "../../../../kernel/tables/layout.ts"
import { change, CHANGES, checks } from "../../lock/changes.ts"
import { Source } from "../changes.ts"
import { PartProperty } from "../rules.ts"
import { faults } from "./faults.ts"
import { MOST_WRITERS } from "./letters.ts"
import {
  actorFor,
  actorsOf,
  type Asked,
  Asks,
  type Ended,
  Key,
  Mode,
  numberOf,
  type Sent,
  SHELL,
  SHELLS_GROUP,
  type TerminalPlan,
  type Typed,
  type Writer,
} from "./plan.ts"
import { TerminalMoment, TerminalProperty } from "./properties.ts"

/** Around what fits into the ring for output, which has 32 KiB. */
const SIZES = [1, 5, 300, 16_383, 32_766, 40_000, 70_000] as const
const WHOLE = 1 << 20
const PIECES = [WHOLE, WHOLE, 4096, 20_000] as const
const MODES = [Mode.LINES, Mode.LINES, Mode.SILENT, Mode.KEYS, Mode.TIMED] as const
const ASKS = [Asks.GROUP, Asks.GROUP, Asks.MODE, Asks.MODE, Asks.FRESH, Asks.DROP] as const
const FLUSHES = [Flush.INPUT, Flush.OUTPUT, Flush.BOTH] as const
const LETTERS_TYPED = [1, 3, 40, 300] as const
const WAITS_MS = [0, 0.05, 0.3, 1, 3, 20] as const
/** The page, the writers, a reader, a sender and a shell. */
const MOST_ACTORS = MOST_WRITERS + 4

const list = <T>(count: number, one: (i: number) => T): T[] =>
  Array.from({ length: count }, (_, i) => one(i))
const writer = (dice: Dice): Writer => ({
  calls: list(dice.between(1, 3), () => dice.pick(SIZES)),
  piece: dice.pick(PIECES),
  polls: dice.chance(0.25),
})
function typed(dice: Dice): Typed[] {
  const press = (key: Key): Typed => ({ afterMs: dice.pick(WAITS_MS), letters: 0, key })
  const lines = list(dice.between(0, 4), (): Typed => ({
    afterMs: dice.pick(WAITS_MS),
    letters: dice.pick(LETTERS_TYPED),
    isOpen: dice.chance(0.3),
  }))
  if (dice.chance(0.3)) {
    lines.splice(dice.below(lines.length + 1), 0, press(Key.STOP))
    lines.push(press(Key.START))
  }
  if (dice.chance(0.2)) lines.splice(dice.below(lines.length + 1), 0, press(Key.INTERRUPT))
  return lines
}
/** Whoever is stopped goes on later, or is ended. */
function sent(dice: Dice, programs: number): Sent[] {
  const to = dice.below(programs)
  const one = (signal: number): Sent => ({ to, afterMs: dice.pick(WAITS_MS), signal })
  // `INT` ends nobody who is stopped, so that one has to go on.
  const kills = dice.chance(0.5) ? [one(Signal.KILL)] : [one(Signal.INT), one(Signal.CONT)]
  if (dice.chance(0.3)) return kills
  const stops = list(dice.between(1, 2), () => [one(Signal.STOP), one(Signal.CONT)]).flat()
  return dice.chance(0.2) ? stops.slice(0, -1).concat(kills) : stops
}
/** The shell puts its own group or another one in front, and changes the settings. */
function asked(dice: Dice, groups: readonly number[]): Asked[] {
  const valueFor = (what: Asks): number => {
    if (what === Asks.GROUP) return dice.pick([SHELLS_GROUP].concat(groups))
    return what === Asks.DROP ? dice.pick(FLUSHES) : dice.pick(MODES)
  }
  return list(dice.between(1, 4), () => {
    const what = dice.pick(ASKS)
    return { afterMs: dice.pick(WAITS_MS), what, value: valueFor(what) }
  })
}
const ended = (dice: Dice, programs: number): Ended => ({
  program: dice.chance(0.2) ? SHELL : dice.below(programs),
  afterMs: dice.pick(WAITS_MS),
  marked: dice.chance(0.6),
})
/** Letters that only new settings give to whoever has waited for them all the time. */
const LATE: Pick<TerminalPlan, "mode" | "types" | "asks"> = {
  mode: Mode.LINES,
  types: [{ afterMs: 1, letters: 3, isOpen: true }],
  asks: [{ afterMs: 20, what: Asks.MODE, value: Mode.KEYS }],
}
function planOf(dice: Dice): TerminalPlan {
  const writers = list(dice.between(1, MOST_WRITERS), () => writer(dice))
  const reads = dice.chance(0.6)
  const programs = writers.length + Number(reads)
  const count = Math.min(programs, dice.pick([1, 1, 2]))
  // The first one leads the first group, and all of them have a program.
  const groups = list(programs, (program) => (program < count ? program : dice.below(count)))
  return {
    isChecked: dice.chance(0.5),
    writers,
    reads,
    groups,
    mode: dice.pick(MODES),
    types: typed(dice),
    // The shell brings only one group to the front in the end.
    holdsBack: count === 1 && dice.chance(0.3),
    asks: dice.chance(0.5) ? asked(dice, groups) : [],
    sends: dice.chance(0.35) ? sent(dice, programs) : [],
    ends: dice.chance(0.4) ? list(dice.between(1, 2), () => ended(dice, programs)) : [],
    mortals: list(programs, (program) => program)
      .filter(() => dice.chance(0.15))
      .concat(dice.chance(0.1) ? SHELL : []),
    sizes: list(dice.pick([0, 0, 1, 3]), () => dice.pick(WAITS_MS)),
    shutsAfterMs: dice.chance(0.15) ? dice.pick(WAITS_MS) : undefined,
    ...(reads && dice.chance(0.1) && LATE),
  }
}

function* smallerWriters(writers: readonly Writer[]): Generator<readonly Writer[]> {
  for (const [i, one] of writers.entries()) {
    if (one.polls) yield writers.with(i, { ...one, polls: false })
    if (one.piece < WHOLE) yield writers.with(i, { ...one, piece: WHOLE })
    if (one.calls.length > 1)
      for (const k of one.calls.keys())
        yield writers.with(i, { ...one, calls: one.calls.toSpliced(k, 1) })
    if (one.calls.some((size) => size > 1))
      yield writers.with(i, { ...one, calls: one.calls.map(() => 1) })
  }
}
function* fewerPrograms(plan: TerminalPlan): Generator<TerminalPlan> {
  const { writers, reads, groups, sends, ends, mortals } = plan
  const last = groups.length - 1
  const isUsed =
    sends.some(({ to }) => to === last) ||
    ends.some(({ program }) => program === last) ||
    mortals.includes(last)
  if (last === 0 || isUsed || !groups.slice(0, last).includes(groups[last]!)) return
  const fewer = { ...plan, groups: groups.slice(0, last) }
  yield reads ? { ...fewer, reads: false } : { ...fewer, writers: writers.slice(0, -1) }
}
function* smaller(plan: TerminalPlan): Generator<TerminalPlan> {
  const { writers, groups, types, asks, sends, ends, mortals, sizes, shutsAfterMs } = plan
  if (shutsAfterMs !== undefined) yield { ...plan, shutsAfterMs: undefined }
  if (sends.length > 0) yield { ...plan, sends: [] }
  for (const i of ends.keys()) yield { ...plan, ends: ends.toSpliced(i, 1) }
  for (const i of mortals.keys()) yield { ...plan, mortals: mortals.toSpliced(i, 1) }
  for (const i of asks.keys()) yield { ...plan, asks: asks.toSpliced(i, 1) }
  if (plan.holdsBack) yield { ...plan, holdsBack: false }
  if (groups.some((group) => group > 0) && asks.length === 0)
    yield { ...plan, groups: groups.map(() => 0) }
  for (const i of sizes.keys()) yield { ...plan, sizes: sizes.toSpliced(i, 1) }
  // Whoever starts the output again stays, or nothing would come out any more.
  for (const [i, { key }] of types.entries())
    if (key !== Key.START) yield { ...plan, types: types.toSpliced(i, 1) }
  yield* fewerPrograms(plan)
  for (const fewer of smallerWriters(writers)) yield { ...plan, writers: fewer }
}

/**
 * The page also looks at its terminals by itself, at last four times in a second. That would hide that nobody has told it of something,
 * because looking at a full ring of typed keys takes as long here.
 */
const LOOKS_RARELY = change(
  "page-looks-rarely",
  Source.PAGE_LOOKS,
  "const LAST_LOOK_MS = 250\n",
  "const LAST_LOOK_MS = 2000\n",
)

export const terminal: ThreadSuite<TerminalPlan> = {
  name: "terminal",
  program: join(import.meta.dir, "terminal-program.ts"),
  always: Object.values<string>(TerminalProperty).concat(
    Object.values(PartProperty),
    Object.values(ThreadProperty),
  ),
  sometimes: Object.values(TerminalMoment),
  mutants: faults,
  changes: CHANGES.concat(LOOKS_RARELY),
  globals: checks,
  actors: MOST_ACTORS,
  length: 4000,
  limit: 2_000_000,
  holdups: { seeds: 0, actors: 0, odds: [0], oddsAtRisk: [0], ms: [1] },
  plan: planOf,
  actorsOf,
  mortals: (plan) => plan.mortals.map((program) => actorFor(numberOf(plan, program))),
  smaller: (plan) => Array.from(smaller(plan)),
}
