import { FaultKind, type Fault } from "./device.ts"
import { AfterFailure, NOTHING_SURVIVES, Survival, type Survivors } from "./medium.ts"
import { OpKind, type Op } from "./model.ts"
import { op, turn, type DiskInput } from "./scenario.ts"
import { End, type Turn } from "./tab.ts"
import { BLOCK } from "./whole-roots.ts"

type Turns = readonly Turn[]
/** One thing that happens to turn `index`, at step `step` of it. */
type Event = (turns: Turns, index: number, step: number) => Turns

function changed(turns: Turns, index: number, part: Partial<Turn>, ...after: Turns): Turns {
  return turns.toSpliced(index, 1, { ...turns[index]!, ...part }, ...after)
}

/** The tab ends there, or the machine. */
const stops =
  (part: Partial<Turn>): Event =>
  (turns, index, step) =>
    changed(turns, index, { stop: { step }, ...part })
const powerCut = (kind: Survival, at = 0): Partial<Turn> => {
  const survivors: Survivors = { kind, at, lengthsLost: 0 }
  return { end: End.POWER, survivors }
}

/** The device fails there, next to what else fails in that turn. */
const fails =
  (kind: FaultKind, times = 1, part: Partial<Turn> = {}, bytes = 0): Event =>
  (turns, index, step) => {
    const survivors = NOTHING_SURVIVES
    const after = AfterFailure.FORGOTTEN
    const fault: Fault = { point: { step }, kind, times, bytes, block: null, survivors, after }
    // First, or it would not come at the steps where the case has a fault of its own.
    return changed(turns, index, { ...part, faults: [fault].concat(turns[index]!.faults) })
  }

/** The tab is hidden there. Before it comes back, others may have their turn. */
const hides =
  (...between: Turns): Event =>
  (turns, index, step) =>
    changed(turns, index, { stop: null, end: End.HIDE, hideAt: { step } }, ...between)
/** A tab that no case has. */
const VISITOR = 9
const visits = (part: Partial<Turn>, ...ops: readonly Op[]): Turn =>
  turn(ops, { tab: VISITOR, checkpointAt: 1, end: End.HIDE, ...part })
const rest = op(OpKind.REST, { ms: 60 })
const writeOwn = op(OpKind.WRITE, { path: "/v", length: BLOCK })
const sync = op(OpKind.SYNC)

/** Another program's requests, one step after the other instead of when the disk Worker sleeps. */
const calls =
  (...ops: readonly Op[]): Event =>
  (turns, index, skip) => {
    const [first, ...others] = ops
    const at = { ...first!, busy: true, skip }
    const all = turns[index]!.ops.flat()
    return changed(turns, index, { ops: [at, ...others, ...all] })
  }

/** What a sweep tries at every step of every turn. */
const events: Readonly<Record<string, Event>> = {
  kill: stops({ end: End.KILL }),
  "kill-torn": stops({ end: End.KILL, sectors: 1 }),
  "power-none": stops(powerCut(Survival.NONE)),
  "power-only-last": stops(powerCut(Survival.ONLY)),
  "power-only-before": stops(powerCut(Survival.ONLY, 1)),
  "power-except-last": stops(powerCut(Survival.EXCEPT)),
  "power-except-before": stops(powerCut(Survival.EXCEPT, 1)),
  "power-except-third": stops(powerCut(Survival.EXCEPT, 2)),
  broken: fails(FaultKind.BROKEN),
  "broken-power": fails(FaultKind.BROKEN, 1, powerCut(Survival.NONE)),
  full: fails(FaultKind.FULL),
  "full-long": fails(FaultKind.FULL, 8),
  ended: fails(FaultKind.ENDED),
  "ended-power": fails(FaultKind.ENDED, 1, powerCut(Survival.NONE)),
  "ended-after": fails(FaultKind.ENDED_AFTER),
  "ended-forgetting": fails(FaultKind.ENDED_FORGETTING, 1, powerCut(Survival.NONE)),
  "ended-twice": fails(FaultKind.ENDED, 2),
  "ended-slowly": fails(FaultKind.ENDED, 1, { refusals: 20 }),
  "torn-in-mark": fails(FaultKind.TORN, 1, {}, 42),
  "torn-after-mark": fails(FaultKind.TORN, 1, {}, 64),
  "torn-twice": fails(FaultKind.TORN, 2, {}, 64),
  "torn-power": fails(FaultKind.TORN, 1, powerCut(Survival.ALL), 64),
  "torn-hide": fails(FaultKind.TORN, 1, { end: End.HIDE }, 64),
  "torn-ended": fails(FaultKind.TORN_ENDED, 1, {}, 20),
  "torn-ended-after-mark": fails(FaultKind.TORN_ENDED, 1, {}, 64),
  hide: hides(),
  "hide-look": hides(visits({}, rest)),
  "hide-visit": hides(visits({}, writeOwn, sync, rest)),
  "hide-visit-dies": hides(visits({ stop: { step: 9 }, end: End.KILL }, writeOwn, sync)),
  "call-write": calls(op(OpKind.WRITE, { length: 2 * BLOCK })),
  "call-truncate": calls(op(OpKind.TRUNCATE)),
  "call-rename": calls(op(OpKind.RENAME, { path: "/b", to: "/a" })),
  "call-read": calls(op(OpKind.READ)),
}

/** The case's own event of that turn, at another step. */
const MOVED = "moved"
function moves(turns: Turns, index: number): Record<string, Event> {
  const { stop, faults, ops, beside } = turns[index]!
  const found: Record<string, Event> = {}
  if (stop) found[`${MOVED}-stop`] = (_, __, step) => changed(turns, index, { stop: { step } })
  for (const [i, fault] of faults.entries()) {
    found[`${MOVED}-fault-${i}`] = (_, __, step) =>
      changed(turns, index, { faults: faults.with(i, { ...fault, point: { step } }) })
  }
  const all = ops.flat()
  const busy = all.findIndex((op) => op.busy)
  if (busy >= 0) {
    found[`${MOVED}-call`] = (_, __, skip) =>
      changed(turns, index, { ops: all.with(busy, { ...all[busy]!, skip }) })
  }
  if (beside.length > 0) {
    found[`${MOVED}-beside`] = (_, __, skip) =>
      changed(turns, index, { beside: beside.with(0, { ...beside[0]!, skip }) })
  }
  return found
}

/** One turn of a case, with everything that can happen in it. */
export interface SweptTurn {
  readonly index: number
  /** Without what cuts it short, to count its steps. */
  readonly whole: DiskInput
  readonly events: Readonly<Record<string, Event>>
}

const MOST_TABS = VISITOR + 1
const withTurns = (input: DiskInput, turns: Turns): DiskInput => ({
  ...input,
  tabs: MOST_TABS,
  turns,
})

export function sweptTurns(input: DiskInput): readonly SweptTurn[] {
  const { turns } = input
  return turns.map((own, index) => {
    const before = turns.slice(0, index)
    const whole = withTurns(input, before.concat({ ...own, stop: null }))
    return { index, whole, events: { ...moves(turns, index), ...events } }
  })
}

export function pointOf(
  input: DiskInput,
  { index, events }: SweptTurn,
  event: string,
  step: number,
): DiskInput {
  return withTurns(input, events[event]!(input.turns, index, step))
}
