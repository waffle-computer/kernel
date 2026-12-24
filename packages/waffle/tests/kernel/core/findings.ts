/** What the scripts of this folder share: a list of what is wrong, other processes and threads, and how the cases run. */
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Head, Job, P, Task } from "../core.ts"
import { broken } from "../world.ts"
import { CheckedCore } from "./checked.ts"
import { Asleep, type Program } from "./program.ts"
import { checkStores, saveReached, strayStores } from "./store-check.ts"

/** What a case found. */
export class Findings {
  readonly wrong: string[] = []
  equal(what: string, got: unknown, want: unknown): void {
    if (got !== want) this.wrong.push(`${what}: ${String(got)} instead of ${String(want)}`)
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
/** Another thread of the process that calls, as somebody who can make calls too. From now on both keep the files that they use. */
export function secondThread(h: Hand): Task {
  const slot = thread(h, h.task, true)
  h.task.threaded = true
  return new Task(slot, h.task.pid, h.task.slot, h.world.kernel.proc(slot, P.Thread))
}

/** That no call of these names needed the TypeScript core. */
export function isInRust(f: Findings, h: Hand, ...names: readonly string[]): void {
  const { core } = h.world.kernel
  if (!(core instanceof CheckedCore)) return
  for (const name of names) f.equal(`${name} in TypeScript`, core.tally.calls[name]!.missed, 0)
}
/** The wait of a program runs `acts` one after the other, and the program is not there to wait for more. Tells how many ran. */
export function onWaits(program: Program, ...acts: readonly (() => void)[]): () => number {
  let waits = 0
  program.onPark = () => {
    const act = acts[waits++]
    if (!act) throw new Asleep("it waits again")
    act()
  }
  return () => waits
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
