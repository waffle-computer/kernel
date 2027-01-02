/**
 * A program is about to start in another Worker, and the engine has no memory left. Nobody knows that, because nobody has asked it
 * since. So the Worker that gives the program away keeps something for it, or whoever starts it hears that there is none.
 */
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test"
import { ENOMEM } from "../../../kernel/abi/wire.ts"
import { Undertaker } from "../../../kernel/page/burial.ts"
import { isBeginning } from "../../../kernel/tables/apps.ts"
import { Job, P, ProcState, Signal } from "../../../kernel/tables/layout.ts"
import { admit } from "../../../kernel/worker/admission/admit.ts"
import { compile } from "../../../kernel/worker/compile.ts"
import type { SlotLimits } from "../../../kernel/worker/instances/slots.ts"
import { type HostOptions, Spread } from "../../../kernel/worker/options.ts"
import { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { ending, execs, REFUSED_SHIFT, spawns, spawnsSeveral } from "../apps/one-file/programs.ts"
import { beside } from "../apps/one-file/world.ts"
import { auditKernel } from "../audit/kernel.ts"
import { bootWith, pageFor } from "../check.ts"
import { sceneOf } from "../scene.ts"
import { WorkerJobs } from "../worker-jobs.ts"
import { sh } from "./driver.ts"
import { fullEngine } from "./full-engine.ts"
import { execsBesideThread } from "./threaded.ts"

const RAN = 7
const CHILD = "/usr/bin/child"
const SEVERAL = 5
const FILES = {
  child: ending(RAN, 0),
  spawns: spawns(CHILD),
  execs: execs(CHILD),
  several: spawnsSeveral(CHILD, SEVERAL, RAN),
} as const
/** Only a program from a file is prepared here, and without that its first thread would hold the others when it waits. */
const THREADS = "threads"
type Name = keyof typeof FILES | typeof THREADS
/** The number of the Worker beside the first. */
const SECOND = 1
/** Nothing is kept there, nor made ahead. */
const NOTHING: SlotLimits = { slots: 0, pages: 0, grown: 0, own: 0 }
/** Empty memories are made ahead, but no instance is kept. */
const EMPTY: SlotLimits = { slots: 0, pages: 0, grown: 0 }
/** Only instances are kept. */
const INSTANCES: SlotLimits = { slots: 12, pages: 480, grown: 64, ahead: 0 }
/** They are kept only until the Worker has had nothing to do for a moment. */
const REST_MS = 20
const SHORTLY: SlotLimits = { ...INSTANCES, restMs: REST_MS, rested: 0, own: 0 }
/** Before whoever takes a program would give up waiting for a memory, which is three seconds. */
const AT_ONCE_MS = 2000

/** The engine of all Workers here. */
const engine = fullEngine({ beforeAll, afterEach, afterAll })
const hosts: Crowded[] = []
afterEach(() => {
  for (const host of hosts.splice(0)) host.stop()
})

/** Something else computes here all the time. So what a program starts goes to the other Worker, and by then the memory is gone. */
class Crowded extends SuspendHost {
  /** What happens right before a program here starts another one. */
  beforeExec = (): void => {}
  declare readonly options: HostOptions
  /** Whether it takes anything that others have sent. */
  takes = true
  /** Whether what a program here starts has to begin in another Worker. */
  isApart = false
  /** Whether what a program here starts may wait in the queue. */
  mayWait = false
  protected override isCrowded(): boolean {
    return true
  }
  protected override comesFirst(p: Parameters<SuspendHost["comesFirst"]>[0]): boolean {
    return !this.mayWait && super.comesFirst(p)
  }
  protected override mustLeave(...given: Parameters<SuspendHost["mustLeave"]>): boolean {
    const [{ slot }] = given
    return (this.isApart && !isBeginning(this.kernel, slot)) || super.mustLeave(...given)
  }
  override exec(...given: Parameters<SuspendHost["exec"]>): number {
    const [{ slot }] = given
    // Not when a command itself begins.
    if (!isBeginning(this.kernel, slot)) this.beforeExec()
    return super.exec(...given)
  }
  protected override takeJob(mayQueue?: boolean): ReturnType<SuspendHost["takeJob"]> {
    return this.takes ? super.takeJob(mayQueue) : undefined
  }
  takeAgain(): void {
    this.takes = true
    this.askJobs()
    // It has heard of one that was sent to it alone, and would not look again.
    const { words, workerWakeAt } = this.kernel
    Atomics.add(words, workerWakeAt, 1)
    Atomics.notify(words, workerWakeAt)
  }
}
/** A command begins in the Worker that gives programs away. */
interface World {
  readonly giver: Crowded
  readonly taker: Crowded
}
async function bootTwo(giving: SlotLimits, taking: SlotLimits): Promise<World> {
  const rows = Object.keys(FILES).map((id) => ({ id, path: `/usr/bin/${id}`, aliases: [] }))
  const options: Pick<HostOptions, "compile" | "spread" | "diagnostic"> = {
    compile: (id, source, checked, signal) =>
      compile(id, source, { admitter: async () => admit }, checked, signal),
    spread: Spread.BUSY,
    diagnostic: () => {},
  }
  const taker = (await bootWith(rows, (id) => FILES[id as keyof typeof FILES], undefined, {
    Host: Crowded,
    ...options,
    kept: taking,
  })) as Crowded
  const giver = beside(taker, { ...options, kept: giving } as HostOptions, Crowded) as Crowded
  hosts.push(giver, taker)
  const { root } = await sceneOf(taker)
  root.put(`/usr/bin/${THREADS}`, execsBesideThread(CHILD), 0o755)
  for (const host of hosts) for (const id of Object.keys(FILES)) await host.programFor(id)
  return { giver, taker }
}
/** A command goes to the other Worker than that of the page, when that one has nothing to do. */
const start = async ({ taker }: World, name: Name): Promise<number> =>
  (await sh(taker, "", { argv: [`/usr/bin/${name}`] })).status
/** With `EMPTY` a Worker makes two memories ahead once it has nothing else to do. */
const AHEAD = 2
async function hasEmptied({ options, slots }: Crowded): Promise<void> {
  if (options.kept === EMPTY) await until(() => slots.held === AHEAD)
}
/** One that went well, so that both Workers have kept what they can. From the next program on the engine has no memory. */
async function warmUp(world: World, name: Name): Promise<void> {
  const { giver, taker } = world
  const { taken } = taker.counters
  expect(await start(world, name)).toBe(RAN)
  expect(taker.counters.taken).toBeGreaterThan(taken)
  await hasEmptied(giver)
  giver.beforeExec = () => void (engine.isFull = true)
}
async function until(isSo: () => boolean): Promise<void> {
  while (!isSo()) await Bun.sleep(1)
}
/** The Worker beside the `first` ends and is buried. */
async function loseSecond(first: Crowded, second: Crowded): Promise<void> {
  second.stop()
  const { page } = pageFor(first.files)
  await new Undertaker(page).find({ number: SECOND, gone: Promise.resolve() })
}
/** The rows of the programs that are on their way, or wait for a Worker in the queue. */
function underWay({ giver: { kernel } }: World): number[] {
  return Array.from({ length: kernel.procHigh }, (_, slot) => slot).filter((slot) => {
    const state: ProcState = kernel.proc(slot, P.State)
    const isThere = state === ProcState.Running || state === ProcState.Ready
    return isThere && kernel.proc(slot, P.Job) === Job.Exec
  })
}
/** Nothing waits for a program any more, and what is kept counts. */
function isWhole({ giver, taker }: World): void {
  const { kernel } = giver
  expect(auditKernel(kernel)).toEqual([])
  for (const { slots } of [giver, taker]) {
    slots.makeRoom()
    expect(slots.held).toBe(0)
  }
  expect([kernel.memoryHeld(), kernel.memoriesHeld()]).toEqual([0, 0])
}

/** How a program ends here whose `exec` returns `-ENOMEM`, when that becomes its exit code. */
const REFUSED = 0x100 - ENOMEM
/** Why the program begins in another Worker, and what the one that starts it ends with when there is no memory. */
const WAYS: readonly (readonly [why: string, name: Name, isApart: boolean, refused: number])[] = [
  ["spawns", "spawns", false, ENOMEM],
  ["execs", "execs", false, ENOMEM],
  ["spawns what can't start here", "spawns", true, ENOMEM],
  ["execs what can't start here", "execs", true, ENOMEM],
  // The other thread has to leave first.
  ["execs with threads", THREADS, false, REFUSED],
]
for (const [why, name, isApart, refused] of WAYS) {
  test(`${why}: it hears that there is no memory when its Worker keeps none`, async () => {
    const world = await bootTwo(NOTHING, NOTHING)
    world.giver.isApart = isApart
    await warmUp(world, name)
    // One was made for the first child, and would do for this one too.
    world.giver.slots.makeRoom()
    expect(await start(world, name)).toBe(refused)
    engine.isFull = false
    isWhole(world)
  })
  for (const [what, giving] of [
    ["an empty memory", EMPTY],
    ["that of a program that has ended", INSTANCES],
  ] as const)
    test(`${why}: the program comes back and begins in ${what}`, async () => {
      const world = await bootTwo(giving, NOTHING)
      world.giver.isApart = isApart
      // Both programs have run here once.
      expect(await start(world, "child")).toBe(RAN)
      await warmUp(world, name)
      const since = performance.now()
      expect(await start(world, name)).toBe(RAN)
      expect(performance.now() - since).toBeLessThan(AT_ONCE_MS)
      expect(world.taker.counters.returned).toBe(1)
      expect(world.giver.counters.returned).toBe(0)
      isWhole(world)
    })
}
test("nothing comes back while the other Worker keeps enough", async () => {
  const world = await bootTwo(EMPTY, INSTANCES)
  await warmUp(world, "spawns")
  expect(await start(world, "spawns")).toBe(RAN)
  expect(world.taker.counters.returned).toBe(0)
  isWhole(world)
})
for (const [what, giving] of [
  ["empty memories", { ...EMPTY, ahead: 4 }],
  ["those of programs that have ended", INSTANCES],
] as const)
  test(`of several that are on their way at once and find ${what}, each runs or is refused`, async () => {
    const world = await bootTwo(giving, NOTHING)
    const { giver, taker } = world
    expect(await start(world, "several")).toBe(SEVERAL)
    giver.slots.makeRoom()
    for (const name of ["child", "spawns"] as const) expect(await start(world, name)).toBe(RAN)
    await until(() => giver.slots.held >= AHEAD)
    let most = 0
    giver.beforeExec = () => {
      engine.isFull = true
      most = Math.max(most, underWay(world).length)
    }
    // The first one goes to the other Worker, and those behind it wait in the queue for the next.
    giver.mayWait = true
    new WorkerJobs(giver.kernel).setRoom(SEVERAL)
    const { returned } = taker.counters
    const status = await start(world, "several")
    const [ran, refused] = [status % (1 << REFUSED_SHIFT), status >> REFUSED_SHIFT]
    expect(ran + refused).toBe(SEVERAL)
    expect(most).toBeGreaterThan(1)
    expect(ran).toBeGreaterThanOrEqual(most)
    expect(taker.counters.returned).toBeGreaterThan(returned)
    isWhole(world)
  })
test("one that its own Worker takes from the queue begins there", async () => {
  const world = await bootTwo(EMPTY, NOTHING)
  const { giver, taker } = world
  await warmUp(world, "spawns")
  taker.takes = false
  // No other one has nothing to do, and the page could start one more.
  new WorkerJobs(taker.kernel).setIdle(false)
  new WorkerJobs(giver.kernel).setRoom(1)
  const status = start(world, "spawns")
  expect(await status).toBe(RAN)
  expect([taker.counters.returned, giver.counters.returned]).toEqual([0, 0])
  isWhole(world)
})
test("what stayed while its Worker rested goes by itself once the program runs elsewhere", async () => {
  const world = await bootTwo(SHORTLY, NOTHING)
  const { giver, taker } = world
  expect(await start(world, "execs")).toBe(RAN)
  taker.takes = false
  const status = start(world, "execs")
  await until(() => underWay(world).length > 0)
  await Bun.sleep(REST_MS * 5)
  expect(giver.slots.held).toBeGreaterThan(0)
  taker.takeAgain()
  expect(await status).toBe(RAN)
  expect(taker.counters.returned).toBe(0)
  await until(() => giver.slots.held === 0)
  isWhole(world)
})
test("what was kept is free again when the program is killed on its way", async () => {
  const world = await bootTwo(EMPTY, NOTHING)
  const { giver, taker } = world
  await warmUp(world, "spawns")
  taker.takes = false
  const status = start(world, "spawns")
  await until(() => underWay(world).length > 0)
  const { kernel } = giver
  const [slot] = underWay(world) as [number]
  const parent = kernel.proc(slot, P.Parent)
  expect(kernel.changes.kill(parent, kernel.proc(slot, P.Pid), Signal.KILL)).toBe(0)
  taker.takeAgain()
  // It hears of that in its first call, and this one makes only the call that ends it.
  expect([Signal.KILL, RAN]).toContain(await status)
  isWhole(world)
})
test("the same when the Worker ends to which it goes", async () => {
  const { giver: second, taker: first } = await bootTwo(NOTHING, EMPTY)
  const world = { giver: first, taker: second }
  const jobs = new WorkerJobs(second.kernel)
  // The command itself begins in the first one.
  jobs.setIdle(false)
  second.takes = false
  first.beforeExec = () => jobs.setIdle(true)
  const status = start({ giver: second, taker: first }, "spawns")
  await until(() => underWay(world).length > 0)
  await loseSecond(first, second)
  expect(await status).toBe(Signal.KILL)
  isWhole(world)
})
test("a program that comes back begins elsewhere when its Worker is gone", async () => {
  const world = await bootTwo(EMPTY, NOTHING)
  const { giver, taker } = world
  await warmUp(world, "execs")
  taker.takes = false
  const status = start(world, "execs")
  await until(() => underWay(world).length > 0)
  await loseSecond(taker, giver)
  taker.takeAgain()
  await until(() => taker.counters.returned > 0)
  engine.isFull = false
  expect(await status).toBe(RAN)
  isWhole({ giver: taker, taker })
})
