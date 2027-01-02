/** What the scripts of this folder share: a list of what is wrong, and how the cases run. */
import { FIRST_PROCESS_LOAD } from "../../../kernel/tables/memory.ts"
import { LoadField, LoadState, Head } from "../../../kernel/tables/store.ts"
import { HeldPages } from "../../../kernel/core/tables.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { F, FILE_BASE, P } from "../../../kernel/tables/layout.ts"
import { broken } from "../world.ts"
import { auditAdded } from "./added.ts"
import { CheckedCore } from "./checked.ts"
import { casesFor } from "./chosen-cases.ts"
import { Asleep, type Program } from "./program.ts"
import { checkStores, saveReached, strayStores } from "./store-check.ts"

const MOST_SHOWN = 60
/** Nobody waits for longer in a test. Whoever would sleep longer than this counts as asleep for ever. */
const HANG_MS = 10_000
/** A value in one line, and no more of a long text than its start. */
function shown(value: unknown): string {
  if (typeof value !== "string") return String(value)
  const start = JSON.stringify(value.slice(0, MOST_SHOWN))
  return value.length > MOST_SHOWN ? `${start}, ${value.length} letters in all,` : start
}
/** Where Rust doesn't do what Linux does yet. */
export interface Gap {
  readonly onLinux: unknown
  readonly inRust: unknown
  readonly why: string
}
/** What a case found. */
export class Findings {
  readonly wrong: string[] = []
  equal(what: string, got: unknown, want: unknown): void {
    if (got !== want) this.wrong.push(`${what}: ${shown(got)} instead of ${shown(want)}`)
  }
  /** No other wrong answer passes for the one that is known. The right one doesn't either, so that the reason goes away then. */
  notYet(what: string, got: unknown, { onLinux, inRust, why }: Gap): void {
    if (got !== onLinux) return this.equal(what, got, inRust)
    this.wrong.push(`${what}: as on Linux now, so it is no longer true that ${why}`)
  }
  isTrue(what: string, holds: boolean): void {
    if (!holds) this.wrong.push(what)
  }
  /** Nobody has the lock, the tables agree with each other, and no file waits to be freed: whoever has left one does that. `own` as in `broken`. */
  isWhole(h: Hand, own: readonly number[] = []): void {
    this.equal("files to be freed", h.world.store[Head.DYING]!, 0)
    this.equal("the lock", h.world.words[h.world.at.base + Head.LOCK], 0)
    const wrong = broken(h.world, own).concat(auditAdded(h.world.kernel))
    this.equal("the tables", wrong.slice(0, 3).join("; "), "")
  }
}
export type Case = (f: Findings) => void | Promise<void>
export type Cases = Readonly<Record<string, Case>>

/** What the first process waits for the disk to bring: a page, or one of the numbers beside those. */
export function askedFor({ world: { words, at }, task }: Hand): number | undefined {
  const question = at.base + Head.LOADS + (FIRST_PROCESS_LOAD + task.slot) * LoadField.WORDS
  const isAsked = words[question + LoadField.STATE] === LoadState.ASKED
  return isAsked ? words[question + LoadField.FIRST] : undefined
}
/** Somebody wants to hear of `changes` from now on, and nobody listens. For calls that go other ways then. */
export function hearOf({ world: { store } }: Hand, changes: number): void {
  store[Head.WATCHED] = changes
}

/** That Rust made every call of these names and left none. */
export function isInRust(f: Findings, h: Hand, ...names: readonly string[]): void {
  const { core } = h.world.kernel
  if (!(core instanceof CheckedCore)) return
  for (const name of names)
    f.equal(`${name}, calls that Rust left`, core.tally.calls[name]!.missed, 0)
}
/** The slot currently occupied by this file. Its public inode number survives eviction. */
export function fileRow({ world }: Hand, path: string): number {
  return world.rowOf(path)
}
/** Only for staging the row of an open file while nobody calls. */
export function setFileWord({ world }: Hand, file: number, field: F, value: number): void {
  world.words[FILE_BASE + file * F.WORDS + field] = value
}

/** Something that whoever waits may sleep through: it isn't for them, or their time is over by then. */
export interface Unheard {
  readonly unheard: () => void
}
/**
 * The wait of a program runs `acts` one after the other, and the program is not there to wait for more. Tells how many ran. The wait
 * goes on after each of them, also when nobody has ended it, so this asks whether somebody has.
 */
export function onWaits(
  program: Program,
  ...acts: readonly ((() => void) | Unheard)[]
): () => number {
  const { kernel } = program.h.world
  let waits = 0
  program.onPark = () => {
    const act = acts[waits++]
    if (!act) throw new Asleep("it waits again")
    if (typeof act !== "function") return act.unheard()
    const { slot } = program.by ?? program.h.task
    const before = kernel.proc(slot, P.Wake)
    act()
    if (kernel.proc(slot, P.Wake) === before) throw new Error(`nobody has ended wait ${waits}`)
  }
  return () => waits
}

/**
 * The wait of a program runs `act` once. From then on it sleeps as in a Worker: until somebody wakes it, or until the moment at which
 * it said that it would look again. When neither comes the call answers `undefined`.
 */
export function sleepsAfter(program: Program, act: () => void): void {
  const { kernel } = program.h.world
  const task = program.by ?? program.h.task
  let isDone = false
  program.onPark = () => {
    const { deadline } = task
    const before = kernel.proc(task.slot, P.Wake)
    if (!isDone) act()
    isDone = true
    if (kernel.proc(task.slot, P.Wake) !== before) return
    if (deadline > performance.now() + HANG_MS) throw new Asleep("nobody wakes it")
    while (performance.now() < deadline) continue
  }
}

/**
 * Time stands still here but for what `act` adds to it, so it doesn't matter how busy the computer is. It stands at a whole
 * millisecond: with a fraction, a time that is added and taken away again can lose a nanosecond.
 */
export function holdsTime(act: (time: { at: number }) => void): void {
  const now = performance.now.bind(performance)
  const time = { at: Math.ceil(now()) }
  performance.now = () => time.at
  try {
    act(time)
  } finally {
    performance.now = now
  }
}

/** Does `work`, and `onCopy` each time when more bytes are in pages that no file has yet. */
export function whileCopying(work: () => void, onCopy: () => void): void {
  const { add } = HeldPages.prototype
  HeldPages.prototype.add = function (this: HeldPages, bytes: Uint8Array) {
    add.call(this, bytes)
    onCopy()
  }
  try {
    work()
  } finally {
    HeldPages.prototype.add = add
  }
}

/** Tells everybody who has asked the disk for something that it is there, or why it isn't: a negative errno. */
export function answerAll({ world }: Hand, errno = 0): void {
  const { store: w, at } = world
  for (let row = Head.LOADS; row < at.undo; row += LoadField.WORDS) {
    if (w[row + LoadField.STATE] !== LoadState.ASKED) continue
    w[row + LoadField.ERRNO] = errno
    w[row + LoadField.STATE] = LoadState.DONE
  }
  world.wakes.diskAnswered()
}

/**
 * Runs the cases whose name has one of the words on the command line, a share of them as `casesFor` says, or all, and ends the process.
 * It fails when none is left.
 */
export async function runCases(cases: Cases, isLeftOut: (name: string) => boolean): Promise<never> {
  const { runs, leftOut } = casesFor(cases, process.argv.slice(2), isLeftOut)
  await checkStores(process.env.LAB_CORE)
  for (const name of leftOut) console.log(`left out: ${name}`)
  let failed = 0
  for (const [name, run] of runs) {
    const findings = new Findings()
    try {
      await run(findings)
    } catch (error) {
      findings.wrong.push(String((error as Error).stack))
    }
    const { wrong } = findings
    if (wrong.length > 0) failed++
    console.log(wrong.length === 0 ? `ok: ${name}` : `WRONG: ${name}\n   ${wrong.join("\n   ")}`)
  }
  await saveReached()
  for (const line of strayStores) console.log(`WRONG: ${line}`)
  process.exit(failed === 0 && strayStores.size === 0 ? 0 : 1)
}
