/**
 * Where a program begins that follows another one with threads. Only the Worker for lanes can start one with an adapter, and that Worker
 * never says that it is ready, because it takes nothing from the queue. Every other program that was for a Worker which is gone begins
 * in any other one.
 * `LAB_CORE=rust bun packages/waffle/tests/kernel/core/next-worker.ts`
 */
import { deepStrictEqual as equal } from "node:assert"
import type { KernelExports } from "../../../kernel/core/host-calls.ts"
import { CORE_FILE } from "../../../kernel/core/source.ts"
import { Caller } from "../../../kernel/core/shared-numbers.ts"
import {
  Job,
  LANES,
  NONE,
  P,
  ProcState,
  Signal,
  THREAD_OVER,
} from "../../../kernel/tables/layout.ts"
import { buildOf, Core, coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { HOST } from "./memory-groups/table.ts"
import { FIRST, NOW, SECOND, Workers } from "./memory-groups/workers.ts"

const core = coreNamed(process.env.LAB_CORE)
if (core === Core.TYPESCRIPT) throw new Error("this is about the core in Rust")
const code = await WebAssembly.compile(await buildOf(core, coreFile)(CORE_FILE))

/** The parent, its child, and a thread of that. All of them are in the first Worker. */
const [PARENT, CHILD, THREAD] = [0, 1, 2] as const
const [PROGRAM, NO_FILE] = [1, -1] as const

type Calls = Pick<KernelExports, "spawn_thread" | "add_program" | "revive" | "next_job">
class Family {
  readonly workers = new Workers(code)
  /** The thread has asked for a program with an adapter, or for one that only the Worker `next` should start. The first thread has left. */
  constructor(next: number) {
    const { workers } = this
    const [host, agent] = workers.by(HOST)
    equal(host.spawn_child(agent, NOW, 0, 0, 0, 0), PARENT)
    workers.put(PARENT, P.Worker, FIRST)
    // It asks for its children, which the page's agent does not.
    workers.put(PARENT, P.Ignored, 0)
    const [parent, caller] = workers.by(PARENT)
    equal(parent.spawn_child(caller, NOW, 0, 0, 0, 0), CHILD)
    workers.put(CHILD, P.Worker, FIRST)
    const [calls, own] = workers.by(CHILD)
    const more = calls as unknown as Calls
    equal(more.add_program(own, PROGRAM, Job.Thread), 0)
    equal(more.spawn_thread(own, PROGRAM, 0, 0, 0, NOW), THREAD)
    workers.take(THREAD, FIRST)
    workers.put(THREAD, P.Job, Job.None)
    const [thread, by] = workers.by(THREAD)
    equal(thread.replace(by, next, Job.Exec, NO_FILE, 0, 0, 0, 0, 0, 0, 0), 1)
    equal(calls.end(own, THREAD_OVER, NOW), 0)
  }
  /** The last thread leaves, so the next program begins. */
  leaves(): void {
    const [calls, own] = this.workers.by(THREAD)
    calls.end(own, 0, NOW)
  }
  condemns(worker: number): void {
    const [page, agent] = this.workers.page
    equal(page.condemn(agent, worker, NOW), 0)
  }
  buries(worker: number): void {
    const [page, agent] = this.workers.page
    equal(page.bury(agent, worker, NOW), 0)
  }
  /** Its number is for another Worker from now on, which has not begun. */
  revives(worker: number): void {
    const [page, agent] = this.workers.page
    equal((page as unknown as Calls).revive(agent, worker), 0)
  }
  /** The process that the Worker for lanes finds when it asks for something to do, or `NONE`. */
  get forLanes(): number {
    const [calls] = this.workers.by(PARENT)
    return (calls as unknown as Calls).next_job(LANES << Caller.SLOT_BITS, 0, NOW) - 1
  }
  get is(): string {
    const { workers } = this
    const [state, worker, job] = [P.State, P.Worker, P.Job].map((field) => workers.of(CHILD, field))
    if (state === ProcState.Zombie) return `over with ${workers.of(CHILD, P.Status)}`
    const what = job === Job.Exec ? "a next program" : "none"
    return state === ProcState.Ready ? `${what} in the queue` : `${what} in Worker ${worker}`
  }
}
const IN_LANES = `a next program in Worker ${LANES}`
/** Whoever has something to do gives it to nobody else, and there is no third Worker. */
const IN_QUEUE = "a next program in the queue"
const KILLED = `over with ${Signal.KILL}`

const cases: Readonly<Record<string, () => void>> = {
  "a program with an adapter begins in the Worker for lanes, which never says that it is ready"() {
    const family = new Family(LANES)
    equal(family.forLanes, NONE)
    family.leaves()
    equal(family.is, IN_LANES)
    equal(family.forLanes, CHILD)
  },
  "the Worker for lanes is gone, and the next one takes the program that came after its burial"() {
    const family = new Family(LANES)
    family.condemns(LANES)
    family.buries(LANES)
    family.leaves()
    equal(family.is, IN_LANES)
    family.revives(LANES)
    equal(family.is, IN_LANES)
    equal(family.forLanes, CHILD)
  },
  "the next Worker for lanes has not begun when the program comes, and takes it"() {
    const family = new Family(LANES)
    for (const isTold of [true, false]) {
      if (isTold) family.condemns(LANES)
      family.buries(LANES)
      family.revives(LANES)
    }
    family.leaves()
    equal(family.is, IN_LANES)
    equal(family.forLanes, CHILD)
  },
  // As with any other start of such a program.
  "a program that comes while the Worker for lanes is told to stop ends with the others there"() {
    const family = new Family(LANES)
    family.condemns(LANES)
    family.leaves()
    equal(family.is, IN_LANES)
    family.buries(LANES)
    equal(family.is, KILLED)
  },
  "a program begins in the Worker that it was for"() {
    const family = new Family(SECOND)
    family.leaves()
    equal(family.is, `a next program in Worker ${SECOND}`)
  },
  "the Worker that a program was for is told to stop, and any other one can take the program"() {
    const family = new Family(SECOND)
    family.condemns(SECOND)
    family.leaves()
    equal(family.is, IN_QUEUE)
    family.buries(SECOND)
    equal(family.is, IN_QUEUE)
  },
  "the Worker that a program was for is gone, and its number waits for one that may never come"() {
    const family = new Family(SECOND)
    family.condemns(SECOND)
    family.buries(SECOND)
    family.revives(SECOND)
    family.leaves()
    equal(family.is, IN_QUEUE)
  },
}
let failed = 0
for (const [name, run] of Object.entries(cases))
  try {
    run()
    console.log(`ok: ${name}`)
  } catch (error) {
    failed++
    console.log(`WRONG: ${name}\n   ${String((error as Error).stack)}`)
  }
process.exit(failed === 0 ? 0 : 1)
