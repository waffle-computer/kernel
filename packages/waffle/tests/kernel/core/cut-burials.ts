/**
 * The page is cut short before any store while it ends the programs of a lost Worker, and makes the call once more. Then they are over,
 * or go on, as after a call that nobody has cut. No memory group and no mapping is needed for that.
 * `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/cut-burials.ts`
 */
import { strictEqual as equal, ok } from "node:assert"
import type { KernelExports } from "../../../kernel/core/host-calls.ts"
import { CORE_FILE } from "../../../kernel/core/source.ts"
import { G, Job, P, PAGE_OWNER, ProcState } from "../../../kernel/tables/layout.ts"
import { buildOf, Core, coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { HOST } from "./memory-groups/table.ts"
import { FIRST, NOW, SECOND, Workers } from "./memory-groups/workers.ts"

const core = coreNamed(process.env.LAB_CORE)
if (core !== Core.CHECKED) throw new Error("only the checked core can be cut short")
const code = await WebAssembly.compile(await buildOf(core, coreFile)(CORE_FILE))

/** The parent, its child in the Worker that is lost, and a thread of that. */
const [PARENT, CHILD, THREAD] = [0, 1, 2] as const
const PROGRAM = 1
const NO_FILE = -1
const MOST_STORES = 5000

type Calls = Pick<KernelExports, "spawn_thread" | "add_program">
/** The child has a pipe, so that its end takes several changes. */
function family(): Workers {
  const workers = new Workers(code)
  const [host, agent] = workers.by(HOST)
  equal(host.spawn_child(agent, NOW, 0, 0, 0, 0), PARENT)
  workers.put(PARENT, P.Worker, FIRST)
  // It asks for its children, which the page's agent does not.
  workers.put(PARENT, P.NoChildWait, 0)
  const [parent, caller] = workers.by(PARENT)
  equal(parent.spawn_child(caller, NOW, 0, 0, 0, 0), CHILD)
  workers.put(CHILD, P.Worker, SECOND)
  const [child, own] = workers.by(CHILD)
  equal(child.pipe(own, 0) >= 0, true)
  return workers
}
function withThread(): Workers {
  const workers = family()
  const [known, own] = workers.by(CHILD)
  const child = known as unknown as Calls
  equal(child.add_program(own, PROGRAM, Job.Thread), 0)
  equal(child.spawn_thread(own, PROGRAM, 0, 0, 0, NOW), THREAD)
  workers.put(THREAD, P.Worker, SECOND)
  workers.put(THREAD, P.Job, Job.None)
  return workers
}
/** It has asked for another program in the first Worker, and was lost before it left this one. */
function asksForNext(): Workers {
  const workers = family()
  const [child, own] = workers.by(CHILD)
  equal(child.replace(own, FIRST, Job.Exec, NO_FILE, 0, 0, 0, 0, 0, 0, 0), 1)
  return workers
}
const condemn = (workers: Workers): void => {
  const [page, agent] = workers.page
  equal(page.condemn(agent, SECOND, NOW), 0)
}
const bury = (workers: Workers): void => {
  const [page, agent] = workers.page
  equal(page.bury(agent, SECOND, NOW), 0)
}

const isOver = (workers: Workers): void => {
  equal(workers.of(CHILD, P.State), ProcState.Zombie)
  equal(workers.of(THREAD, P.State), ProcState.Free)
}
const goesOn = (workers: Workers): void => {
  equal(workers.of(CHILD, P.State), ProcState.Running)
  equal(workers.of(CHILD, P.Worker), FIRST)
  equal(workers.of(CHILD, P.Job), Job.Exec)
}

interface Way {
  /** What the page does before it is cut short, and what it does after that. */
  readonly before?: (workers: Workers) => void
  readonly cut: (workers: Workers) => void
  readonly again: readonly ((workers: Workers) => void)[]
}
const WAYS: Readonly<Record<string, Way>> = {
  "nobody told it to stop": { cut: bury, again: [bury] },
  "it is told to stop once more": { cut: condemn, again: [condemn, bury] },
  "it has stopped before that": { cut: condemn, again: [bury] },
  "it was told to stop": { before: condemn, cut: bury, again: [bury] },
}
const PROGRAMS = [
  ["a program", family, isOver],
  ["a program with a thread", withThread, isOver],
  ["a program before the next one", asksForNext, goesOn],
] as const

/** What depends on how often a call was made, and where somebody looks first for something free. */
const REPEATS = [G.Deaths, G.FileHint, G.PipeHint] as const
function forgetRepeats(workers: Workers): void {
  for (const at of REPEATS) workers.words[at] = 0
  workers.put(CHILD, P.Executed, 0)
}
/** Cuts the page short before each store, and each time everything is in the end as it is without that. */
function cutEverywhere(
  name: string,
  { before, cut, again }: Way,
  prepare: () => Workers,
  check: (workers: Workers) => void,
): number {
  const workers = prepare()
  before?.(workers)
  const start = workers.save()
  cut(workers)
  if (cut !== bury) bury(workers)
  check(workers)
  forgetRepeats(workers)
  const uncut = workers.save()
  for (let step = 0; step < MOST_STORES; step++) {
    workers.restore(start)
    if (!workers.stopAt(step, () => cut(workers))) return step
    workers.repair(PAGE_OWNER)
    for (const call of again) call(workers)
    const where = `${name}, stopped at ${step}`
    try {
      check(workers)
    } catch (error) {
      throw new Error(where, { cause: error })
    }
    forgetRepeats(workers)
    ok(workers.isAs(uncut), where)
  }
  throw new Error(`${name} never ends`)
}
let steps = 0
for (const [program, prepare, check] of PROGRAMS)
  for (const [name, way] of Object.entries(WAYS)) {
    const cuts = cutEverywhere(`${program}, ${name}`, way, prepare, check)
    ok(cuts > 0)
    steps += cuts
  }
console.log(`ok: the page was cut short ${steps} times`)
