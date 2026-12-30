import { KernelRows as K } from "../../../kernel/core.ts"
import { LOCK_OWNER } from "../../../../kernel/tables/store.ts"
import { P, WOULD_BLOCK } from "../../../../kernel/tables/layout.ts"
import { Seen } from "../../lock/watch.ts"
import { Happened, type Note, type Rules } from "../../threads.ts"
import { Called } from "../calls.ts"
import { PartRules } from "../rules.ts"
import { AT, usedRows, wordsOf } from "../tables.ts"
import { CHILD, extra, type Family, How, INIT, N, pageOf, PARENT, Saw } from "./plan.ts"
import { FamilyProperty as Rule, Moment, Order } from "./properties.ts"
import { Signals } from "./signals.ts"
import { Waits } from "./waits.ts"

function moments(rules: Rules, plan: Family, notes: readonly Note[]): void {
  const helper = extra(plan)
  let between = false
  let exiting = false
  let held = false
  let leaving = false
  for (const { actor, kind, a, b } of notes) {
    if (actor === CHILD && kind === Seen.LOCK && (a ^ b) & LOCK_OWNER) held = (b & LOCK_OWNER) !== 0
    if (actor === PARENT && kind === N.ANSWER) between = a === WOULD_BLOCK
    if (actor === PARENT && kind === N.ASKS) between = false
    if (actor === PARENT && kind === Called.SLEEPS) {
      between = false
      rules.sometimes(Moment.SLEPT)
    }
    if (actor === CHILD && kind === N.ENDS) exiting = true
    if (actor === CHILD && kind === N.GONE && between) rules.sometimes(Order.BETWEEN)
    if (actor === CHILD && kind === Called.SLEEPS && plan.how === How.STOP)
      rules.sometimes(Order.STOPPED)
    if (actor === helper && kind === N.ENDS) leaving = true
    if (actor === helper && kind === N.GONE) leaving = false
    if (kind === N.SENT && leaving && plan.how === How.THREAD) rules.sometimes(Order.LEAVING)
    if (kind === Happened.DIED && exiting && held) rules.sometimes(Order.CUT)
  }
}
/** The child stands still, or one of its threads waits for a signal, and what ends that comes at a rare moment. */
function wakings(rules: Rules, plan: Family, notes: readonly Note[]): void {
  let looks = false
  let asleep = false
  let missed = false
  for (const { actor, kind, a, b } of notes) {
    if (actor === CHILD && kind === N.LOOKS) looks = true
    if (actor === CHILD && kind === Called.SLEEPS) {
      looks = false
      asleep = true
    }
    if (kind === Saw.WOKE && a === CHILD) asleep = false
    if (kind === Saw.STOPPED && a === CHILD && !b && looks) rules.sometimes(Order.CONTINUED)
    // The sender left it asleep and chose the other thread, but this one gets the signal in the end.
    if (actor === INIT && kind === N.SENT && plan.sigwait && asleep) missed = true
    if (actor === CHILD && kind === N.HANDLED && missed) rules.sometimes(Order.PASSED)
    if (actor === extra(plan) && kind === N.HANDLED) missed = false
  }
}

export function check(
  rules: Rules,
  notes: readonly Note[],
  plan: Family,
  memory: SharedArrayBuffer,
  pids: Int32Array,
  rust: boolean,
): void {
  const parts = new PartRules(rules, pageOf(plan))
  const { words } = wordsOf(memory)
  const waits = new Waits(rules, plan, rust, (actor) => pids[actor]!)
  const signals = new Signals(rules, plan)
  const releases = lastReleases(notes, plan)
  for (const note of notes) {
    parts.add(note)
    signals.add(note, parts.lock.owners.holder)
    waits.add(note)
    if (releases.has(note)) waits.released(note.actor)
    if (note.kind === N.BURIED) {
      parts.buried(CHILD)
      rules.sometimes(Moment.BURIED)
    }
  }
  waits.finish()
  signals.finish()
  moments(rules, plan, notes)
  wakings(rules, plan, notes)
  const processes = usedRows(words, K.PROC_BASE, AT.processes, P.WORDS, P.State)
  const files = usedRows(words, K.FILE_BASE, K.MAX_FILES, K.F.WORDS, K.F.Kind)
  const blocks = usedRows(words, K.BLOCK_BASE, AT.blocks, 1, 0)
  const free = plan.codes.every(
    (_, i) => words[K.MEMORY_BASE + i * K.M.WORDS + K.M.State] === K.MemoryState.Free,
  )
  // Only the page stays.
  rules.always(
    Rule.LEFT,
    processes === 1 && !files && !blocks && free,
    "something is left of an ended process",
    `${processes} rows, ${files} files, ${blocks} blocks, memories free: ${free}`,
  )
  parts.end(memory)
}

/** A busy Rust call may take the lock and give it back just to try again. Only the last
 * release belongs to the operation. Burial may finish an exit in a separate change. */
function lastReleases(notes: readonly Note[], plan: Family): Set<Note> {
  const calls = new Set<number>()
  const releases = new Set<Note>()
  for (const note of notes.toReversed()) {
    const { actor, kind, a, b } = note
    if (kind === N.ANSWER || kind === N.GONE || kind === N.SENT) calls.add(actor)
    if (kind !== Seen.LOCK || !(a & LOCK_OWNER) || b & LOCK_OWNER) continue
    if (calls.delete(actor) || actor === pageOf(plan) || (actor === CHILD && plan.how === How.LOST))
      releases.add(note)
  }
  return releases
}
