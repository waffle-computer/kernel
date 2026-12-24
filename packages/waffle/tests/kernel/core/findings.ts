/** What the scripts of this folder share: a list of what is wrong, other processes and threads, and how the cases run. */
import { FIRST_PROCESS_LOAD } from "../../../kernel/core-ts/combined/kernel/memory.ts"
import {
  COLD_MAP,
  InodeField,
  LoadField,
  LoadState,
} from "../../../kernel/core-ts/files/src/shared/layout.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Head, Job, P, Task } from "../core.ts"
import { broken } from "../world.ts"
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
    this.equal("the tables", broken(h.world).slice(0, 3).join("; "), "")
  }
}
export type Case = (f: Findings) => void | Promise<void>
export type Cases = Readonly<Record<string, Case>>

export const childOf = (h: Hand, task: Task, worker?: number): Task => {
  const { kernel } = h.world
  const slot = kernel.fork(task.slot)
  if (slot < 0) throw new Error(`fork: ${slot}`)
  if (worker !== undefined) kernel.setProc(slot, P.Worker, worker)
  return new Task(slot, kernel.proc(slot, P.Pid))
}
/** Another thread of a process, which has begun when it `runs`. Answers its row. */
export function thread(h: Hand, task: Task, runs: boolean): number {
  const { kernel } = h.world
  kernel.addModule(0, Job.Thread)
  kernel.begin()
  kernel.setIdle(false)
  if (kernel.spawnThread(task.slot, 0, 0) < 0) throw new Error("no thread")
  if (runs) kernel.finishJob(kernel.nextJob())
  return (kernel as unknown as { nextThread(slot: number): number }).nextThread(task.slot)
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
    this.w[this.question + LoadField.STATE] = LoadState.DONE
    this.h.world.kernel.wakeDiskWaiters()
  }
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
