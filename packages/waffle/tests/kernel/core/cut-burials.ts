/**
 * The page is cut short before any store while it ends the programs of a lost Worker, and makes the call once more. Then they are over,
 * or go on, as after a call that nobody has cut. No memory group and no mapping is needed for that.
 * `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/cut-burials.ts`
 */
import { strictEqual as equal, ok } from "node:assert"
import type { KernelExports, WithoutLock } from "../../../kernel/core/host-calls.ts"
import { CORE_FILE } from "../../../kernel/core/source.ts"
import {
  G,
  Job,
  P,
  PAGE_OWNER,
  ProcState,
  Signal,
  THREAD_OVER,
} from "../../../kernel/tables/layout.ts"
import { buildOf, Core, coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { HOST } from "./memory-groups/table.ts"
import { FIRST, type GroupCalls, NOW, SECOND, Workers } from "./memory-groups/workers.ts"

const core = coreNamed(process.env.LAB_CORE)
if (core !== Core.CHECKED) throw new Error("only the checked core can be cut short")
const code = await WebAssembly.compile(await buildOf(core, coreFile)(CORE_FILE))

/** The parent, its child in the Worker that is lost, and a thread of that. */
const [PARENT, CHILD, THREAD] = [0, 1, 2] as const
const PROGRAM = 1
const NO_FILE = -1
const MOST_STORES = 5000
/** A Worker without programs, and a runner that no process has. */
const [THIRD, NO_RUNNER] = [3, 999] as const

type Calls = Pick<KernelExports, "spawn_thread" | "add_program">
/** The child has a pipe, so that its end takes several changes. */
function family(): Workers {
  const workers = new Workers(code)
  const [host, agent] = workers.by(HOST)
  equal(host.spawn_child(agent, NOW, 0, 0, 0, 0), PARENT)
  workers.put(PARENT, P.Worker, FIRST)
  // It asks for its children, which the page's agent does not.
  workers.put(PARENT, P.Ignored, 0)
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
  workers.take(THREAD, SECOND)
  workers.put(THREAD, P.Job, Job.None)
  return workers
}
/** It has asked for another program in the Worker `only`, and was lost before it left this one. */
function asksForNext(only: number, slot: number = CHILD, workers = family()): Workers {
  const [child, own] = workers.by(slot)
  equal(child.replace(own, only, Job.Exec, NO_FILE, 0, 0, 0, 0, 0, 0, 0), 1)
  return workers
}
/** The first thread has left, and the other one has asked for a program that begins in its own Worker. */
function lastAsks(): Workers {
  const workers = withThread()
  const [child, own] = workers.by(CHILD)
  equal(child.end(own, THREAD_OVER, NOW), 0)
  return asksForNext(SECOND, THREAD, workers)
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
const isKilled = (workers: Workers): void => {
  isOver(workers)
  equal(workers.of(CHILD, P.Status), Signal.KILL)
}
/** In the first Worker, which is idle. No program begins in one that is gone. */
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
  ["a program before the next one", () => asksForNext(FIRST), goesOn],
  ["a program before the next one in the same Worker", () => asksForNext(SECOND), goesOn],
  ["the last thread before the next program in the same Worker", lastAsks, goesOn],
] as const

/** What the page does about its own call that was cut off, or only the lock is given back, as when that is cut off too. */
const REPAIRS = [
  [
    "it repairs that itself",
    (workers: Workers): void => {
      const [page, agent] = workers.page
      ;(page as unknown as WithoutLock).abandon(agent, NOW)
    },
  ],
  ["only the lock is given back", (workers: Workers): void => workers.repair(PAGE_OWNER)],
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
  // Once more changes nothing.
  bury(workers)
  check(workers)
  forgetRepeats(workers)
  const uncut = workers.save()
  const isCutAt = (step: number, [how, repair]: (typeof REPAIRS)[number]): boolean => {
    workers.restore(start)
    const isCut = workers.stopAt(step, () => cut(workers))
    if (!isCut) return false
    repair(workers)
    for (const call of again) call(workers)
    const where = `${name}, stopped at ${step}, and ${how}`
    at(where, () => check(workers))
    forgetRepeats(workers)
    ok(workers.isAs(uncut), where)
    return true
  }
  for (let step = 0; step < MOST_STORES; step++)
    if (!REPAIRS.map((repair) => isCutAt(step, repair)).every(Boolean)) return step
  throw new Error(`${name} never ends`)
}
function at(where: string, check: () => void): void {
  try {
    check()
  } catch (error) {
    throw new Error(where, { cause: error })
  }
}

/** What somebody else may do between the moment when the lock of a lost Worker is free and its burial. */
const BETWEEN: Readonly<Record<string, (calls: GroupCalls, caller: number) => number>> = {
  "nothing happens": () => 0,
  "a runner is gone that nobody has": (calls, caller) => calls.runner_gone(caller, NO_RUNNER, NOW),
  "another Worker is told to stop": (calls, caller) => calls.condemn(caller, THIRD, NOW),
  "another Worker is buried": (calls, caller) => calls.bury(caller, THIRD, NOW),
}
/** Whoever looks without the lock sees that a program is to come, however far its start is. */
const isToCome = (workers: Workers): boolean =>
  workers.of(CHILD, P.After) !== Job.None || workers.of(CHILD, P.Job) !== Job.None
/** A Worker is lost at any store while its thread leaves for the next program, or for good. Whoever comes first finishes that. */
function loseEverywhere(
  prepare: () => Workers,
  slot: number,
  check: (workers: Workers) => void,
): number {
  const workers = prepare()
  const start = workers.save()
  const [calls, own] = workers.by(slot)
  let step = 0
  for (let isLost = true; isLost; step++)
    for (const [name, between] of Object.entries(BETWEEN)) {
      workers.restore(start)
      isLost = workers.stopAt(step, () => calls.end(own, 0, NOW))
      if (!isLost) break
      if (check === goesOn) ok(isToCome(workers), `no program is to come at ${step}`)
      workers.repair(SECOND)
      // The Worker still lived when it got the next program, so that one is lost with it.
      const hasBegun =
        workers.of(CHILD, P.Job) === Job.Exec && workers.of(CHILD, P.After) === Job.None
      equal(between(...workers.page), 0)
      bury(workers)
      at(`lost at ${step}, then ${name}`, () => (hasBegun ? isKilled : check)(workers))
    }
  return step - 1
}
let steps = 0
for (const [program, prepare, check] of PROGRAMS)
  for (const [name, way] of Object.entries(WAYS)) {
    const cuts = cutEverywhere(`${program}, ${name}`, way, prepare, check)
    ok(cuts > 0)
    steps += cuts
  }
console.log(`ok: the page was cut short ${steps} times`)
const lost = loseEverywhere(lastAsks, THREAD, goesOn) + loseEverywhere(family, CHILD, isOver)
ok(lost > 0)
console.log(`ok: a Worker was lost ${lost} times`)
