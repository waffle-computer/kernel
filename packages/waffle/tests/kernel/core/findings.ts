/** What the scripts of this folder share: a list of what is wrong, and how the cases run. */
import { FIRST_PROCESS_LOAD } from "../../../kernel/tables/memory.ts"
import { LoadField, LoadState, Head } from "../../../kernel/tables/store.ts"
import { HeldPages } from "../../../kernel/core/tables.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { F, FILE_BASE, P } from "../../../kernel/tables/layout.ts"
import { comparisonFiles } from "../in-typescript.ts"
import { broken } from "../world.ts"
import { auditAdded } from "./added.ts"
import { CheckedCore } from "./checked.ts"
import { Asleep, type Program } from "./program.ts"
import { checkStores, saveReached, strayStores } from "./store-check.ts"

const MOST_SHOWN = 60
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
  /** Nobody has the lock, the tables agree with each other, and in Rust no file waits to be freed: whoever has left one does that. `own` as in `broken`. */
  isWhole(h: Hand, own: readonly number[] = []): void {
    if (h.world.kernel.core) this.equal("files to be freed", h.world.store[Head.DYING]!, 0)
    this.equal("the lock", h.world.words[h.world.at.base + Head.LOCK], 0)
    const wrong = broken(h.world, own).concat(auditAdded(h.world.kernel))
    this.equal("the tables", wrong.slice(0, 3).join("; "), "")
  }
}
export type Case = (f: Findings) => void | Promise<void>
export type Cases = Readonly<Record<string, Case>>
/** The core in TypeScript keeps its faults. This shows that a case sees one, and that the fault is still there. */
export const hasToFail =
  (run: Case): Case =>
  async (f) => {
    const own = new Findings()
    try {
      await run(own)
    } catch (error) {
      own.isTrue(String(error), false)
    }
    f.isTrue("it is right in TypeScript too, so it shows no fault", own.wrong.length > 0)
  }
/** The same cases, each of which has to fail. */
export const turned = (all: Cases): Cases =>
  Object.fromEntries(Object.entries(all).map(([name, run]) => [name, hasToFail(run)]))

/** What the first process waits for the disk to bring: a page, or one of the numbers beside those. */
export function askedFor({ world: { words, at }, task }: Hand): number | undefined {
  const question = at.base + Head.LOADS + (FIRST_PROCESS_LOAD + task.slot) * LoadField.WORDS
  const isAsked = words[question + LoadField.STATE] === LoadState.ASKED
  return isAsked ? words[question + LoadField.FIRST] : undefined
}
/** Somebody wants to hear of `changes` from now on, and nobody listens. For calls that go other ways then. */
export function hearOf({ world: { files, kernel, store } }: Hand, changes: number): void {
  const tell = (): void => {}
  if (!kernel.core)
    comparisonFiles(files).witness = { tell, tellOpen: tell, tellGone: tell, spread: tell }
  store[Head.WATCHED] = changes
}

/** That no call of these names needed the TypeScript core. */
export function isInRust(f: Findings, h: Hand, ...names: readonly string[]): void {
  const { core } = h.world.kernel
  if (!(core instanceof CheckedCore)) return
  for (const name of names) f.equal(`${name} in TypeScript`, core.tally.calls[name]!.missed, 0)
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

/** `2/6` is the second of six shares: every sixth case, so that the slow ones are not all in the same. */
const SHARE = /^(\d+)\/(\d+)$/
function askedOf(names: readonly string[], asked: readonly string[]): readonly string[] {
  if (asked.length === 0) return names
  const [share, of] = SHARE.exec(asked[0]!)?.slice(1).map(Number) ?? []
  if (share && of) return names.filter((_, at) => at % of === share - 1)
  return names.filter((name) => asked.some((part) => name.includes(part)))
}

/** Runs the cases whose name has one of the words on the command line, a share of them, or all, and ends the process. */
export async function runCases(cases: Cases, isLeftOut: (name: string) => boolean): Promise<never> {
  await checkStores(process.env.LAB_CORE)
  let failed = 0
  for (const name of askedOf(Object.keys(cases), process.argv.slice(2))) {
    if (isLeftOut(name)) {
      console.log(`left out: ${name}`)
      continue
    }
    const findings = new Findings()
    try {
      await cases[name]!(findings)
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
