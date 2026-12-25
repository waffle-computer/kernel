/** What the scripts of this folder share: a list of what is wrong, and how the cases run. */
import { FIRST_PROCESS_LOAD } from "../../../kernel/core-ts/combined/kernel/memory.ts"
import {
  COLD_MAP,
  InodeField,
  LoadField,
  LoadState,
} from "../../../kernel/core-ts/files/src/shared/layout.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Change, Head } from "../core.ts"
import { broken } from "../world.ts"
import { auditAdded } from "./added.ts"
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
  /** Nobody has the lock, and the tables agree with each other. */
  isWhole(h: Hand): void {
    this.equal("the lock", h.world.words[h.world.at.base + Head.LOCK], 0)
    const wrong = broken(h.world).concat(auditAdded(h.world.kernel))
    this.equal("the tables", wrong.slice(0, 3).join("; "), "")
  }
}
export type Case = (f: Findings) => void | Promise<void>
export type Cases = Readonly<Record<string, Case>>

/** Somebody wants to hear of `changes` from now on. Only TypeScript tells such things, so calls go on there. */
export function hearOf(
  { world: { files } }: Hand,
  changes: number,
  tell: (change: Change) => void = () => {},
): void {
  files.witness = { tell, tellOpen: tell, tellGone: () => tell(Change.GONE), spread() {} }
  files.w[Head.WATCHED] = changes
}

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
  /** What became of the question for the page. */
  get state(): number {
    return this.w[this.question + LoadField.STATE]!
  }
  get isAsked(): boolean {
    return this.state === LoadState.ASKED && this.w[this.question + LoadField.FIRST] === this.index
  }
  /** The disk brings the page, and wakes whoever is on the list by then. */
  answer(): void {
    this.w[this.page] = this.kept
    this.answerInVain()
  }
  /** The page has to make room for another one before the call sees it. */
  answerInVain(): void {
    this.w[this.question + LoadField.STATE] = LoadState.DONE
    this.h.world.kernel.wakeDiskWaiters()
  }
}

/** Tells everybody who has asked the disk for something that it is there, or why it isn't: a negative errno. */
export function answerAll({ world }: Hand, errno = 0): void {
  const { w, at } = world.files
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
