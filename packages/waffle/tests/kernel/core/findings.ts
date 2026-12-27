/** What the scripts of this folder share: a list of what is wrong, and how the cases run. */
import { FIRST_PROCESS_LOAD } from "../../../kernel/core-ts/combined/kernel/memory.ts"
import {
  COLD_MAP,
  InodeField,
  LoadField,
  LoadState,
} from "../../../kernel/core-ts/files/src/shared/layout.ts"
import { HeldPages } from "../../../kernel/core/tables.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Head, newStat, P, ROOT_INO } from "../core.ts"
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
/** What a case found. */
export class Findings {
  readonly wrong: string[] = []
  equal(what: string, got: unknown, want: unknown): void {
    if (got !== want) this.wrong.push(`${what}: ${shown(got)} instead of ${shown(want)}`)
  }
  isTrue(what: string, holds: boolean): void {
    if (!holds) this.wrong.push(what)
  }
  /** Nobody has the lock, the tables agree with each other, and in Rust no file waits to be freed: whoever has left one does that. */
  isWhole(h: Hand): void {
    if (h.world.kernel.core) this.equal("files to be freed", h.world.store[Head.DYING]!, 0)
    this.equal("the lock", h.world.words[h.world.at.base + Head.LOCK], 0)
    const wrong = broken(h.world).concat(auditAdded(h.world.kernel))
    this.equal("the tables", wrong.slice(0, 3).join("; "), "")
  }
}
export type Case = (f: Findings) => void | Promise<void>
export type Cases = Readonly<Record<string, Case>>

/** A file of which only the disk has a page, the first one or another. The test is the disk, and answers the first process. */
export class ColdFile {
  private readonly w: Int32Array
  private readonly page: number
  private readonly question: number
  private readonly kept: number
  constructor(
    private readonly h: Hand,
    path: string,
    private readonly index = 0,
  ) {
    const { words, at } = h.world
    this.w = words.subarray(at.base)
    this.page = at.inode + h.look(path).ino * InodeField.WORDS + InodeField.DIRECT + index
    this.question = Head.LOADS + (FIRST_PROCESS_LOAD + h.task.slot) * LoadField.WORDS
    this.kept = this.w[this.page]!
    this.w[this.page] = COLD_MAP
  }
  /** What became of the last question, for this page or another one. */
  get state(): number {
    return this.w[this.question + LoadField.STATE]!
  }
  get isAsked(): boolean {
    return this.state === LoadState.ASKED && this.w[this.question + LoadField.FIRST] === this.index
  }
  /** So many pages from this one on are asked for. */
  get count(): number {
    return this.w[this.question + LoadField.COUNT]!
  }
  /** The disk brings the page, and wakes whoever is on the list by then. */
  answer(): void {
    this.comeBack()
    this.answerInVain()
  }
  comeBack(): void {
    this.w[this.page] = this.kept
  }
  leave(): void {
    this.w[this.page] = COLD_MAP
  }
  /** Whether the file has the page that came back, and not another one in its place. */
  get isBack(): boolean {
    return this.w[this.page] === this.kept
  }
  /** The page has to make room for another one before the call sees it. */
  answerInVain(): void {
    this.w[this.question + LoadField.STATE] = LoadState.DONE
    this.h.world.kernel.wakeDiskWaiters()
  }
}

/** What the first process waits for the disk to bring: a page, or one of the numbers beside those. */
export function askedFor({ world: { words, at }, task }: Hand): number | undefined {
  const question = at.base + Head.LOADS + (FIRST_PROCESS_LOAD + task.slot) * LoadField.WORDS
  const isAsked = words[question + LoadField.STATE] === LoadState.ASKED
  return isAsked ? words[question + LoadField.FIRST] : undefined
}
/** Somebody wants to hear of `changes` from now on, and nobody listens. For calls that go other ways then. */
export function hearOf({ world: { files } }: Hand, changes: number): void {
  const tell = (): void => {}
  files.witness = { tell, tellOpen: tell, tellGone: tell, spread: tell }
  files.w[Head.WATCHED] = changes
}

/** That no call of these names needed the TypeScript core. */
export function isInRust(f: Findings, h: Hand, ...names: readonly string[]): void {
  const { core } = h.world.kernel
  if (!(core instanceof CheckedCore)) return
  for (const name of names) f.equal(`${name} in TypeScript`, core.tally.calls[name]!.missed, 0)
}
/** The slot currently occupied by this file. Its public inode number survives eviction. */
export function fileRow({ world: { files } }: Hand, path: string): number {
  const stat = newStat()
  const errno = files.stat(ROOT_INO, path, true, stat)
  if (errno !== 0) throw new Error(`stat ${path}: ${errno}`)
  return stat.row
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

/** Time stands still here but for what `act` adds to it, so it doesn't matter how busy the computer is. */
export function holdsTime(act: (time: { at: number }) => void): void {
  const now = performance.now.bind(performance)
  const time = { at: now() }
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
  world.kernel.wakeDiskWaiters()
}

/** Runs the cases whose name has one of the words on the command line, or all, and ends the process. */
export async function runCases(cases: Cases, isLeftOut: (name: string) => boolean): Promise<never> {
  const asked = process.argv.slice(2)
  await checkStores(process.env.LAB_CORE)
  let failed = 0
  for (const [name, run] of Object.entries(cases)) {
    if (asked.length > 0 && !asked.some((part) => name.includes(part))) continue
    if (isLeftOut(name)) {
      console.log(`left out: ${name}`)
      continue
    }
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
