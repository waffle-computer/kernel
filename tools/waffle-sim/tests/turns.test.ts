import { heapStats } from "bun:jsc"
import { expect, test } from "bun:test"
import { ActorKilledError } from "../actor.ts"
import { WorldProperty } from "../properties.ts"
import { Verdict } from "../trace.ts"
import type { World } from "../world.ts"
import { simulate, testProgram } from "./simulate.ts"
import type * as asyncProgram from "./programs/async.ts"

const program = await testProgram<typeof asyncProgram>("async")
type AsyncProgram = typeof asyncProgram
/** Far more than the engine takes to let go of a finished run. */
const COLLECTED_MS = 20_000

/** Run one call in a page of its own. */
function inPage<Result>(task: (program: AsyncProgram) => Result) {
  let result: Awaited<Result> | undefined
  const run = simulate(async (world) => {
    result = await world.call(world.spawn("page", program), "task", task)
  })
  return run.then((simulated) => ({ ...simulated, result }))
}

test("an event runs every microtask it causes, however deep", async () => {
  const { result, lines } = await inPage((page) => page.deepChain(10_000))
  expect(result).toBe(10_000)
  // The header is not written here: scenario, boot, call, reply and the end.
  expect(lines).toHaveLength(5)
})

test("a rejection caught in its own event is not reported", async () => {
  const { verdict } = await inPage((page) => page.rejectAndCatch())
  expect(verdict).toBe(Verdict.PASSED)
})

test("a rejection caught in a later event is reported, against the event that left it", async () => {
  const { verdict, violation, lines } = await simulate(async (world) => {
    const page = world.spawn("page", program)
    // Both calls are queued before either runs, so the catch is the very next thing the page does.
    const left = world.call(page, "reject", (exports) => exports.rejectAndKeep())
    const caught = world.call(page, "catch", (exports) => exports.catchKept())
    await Promise.all([left, caught])
  })
  expect(verdict).toBe(Verdict.FAILED)
  expect(violation?.property).toBe(WorldProperty.NO_UNHANDLED_ERROR)
  expect(violation?.cause).toBe("page: Error: caught too late")
  expect(JSON.parse(lines.at(-2)!)).toMatchObject({ on: "page#1", detail: "reject" })
})

test("an error thrown by a timer belongs to its actor", async () => {
  const { violation } = await inPage((page) => page.throwInTimer())
  expect(violation).toMatchObject({
    property: WorldProperty.NO_UNHANDLED_ERROR,
    cause: "page: Error: thrown by a timer",
  })
})

test("work that comes back through the host is caught in the turn it does", async () => {
  const { verdict, violation } = await inPage((page) =>
    page.resumeFrom((resume) => {
      setImmediate(resume)
    }),
  )
  expect(verdict).toBe(Verdict.FAILED)
  expect(violation).toMatchObject({
    property: WorldProperty.NO_HOST_ESCAPE,
    cause: "page used setTimeout outside its own event",
  })
})

test("one actor's code cannot run in another actor's event", async () => {
  const { violation } = await simulate(async (world) => {
    const first = world.spawn("first", program)
    const second = world.spawn("second", program)
    await world.call(first, "start", () => undefined)
    // Runs the first actor's timer code directly, as an unscheduled promise between them would.
    await world.call(second, "borrow", () => first.program.sleep(1))
  })
  expect(violation).toMatchObject({
    property: WorldProperty.NO_HOST_ESCAPE,
    cause: "first used setTimeout outside its own event",
  })
})

test("virtual time jumps to the next timer, and a timer never fires early", async () => {
  const hour = 3_600_000
  expect((await inPage((page) => page.sleep(hour))).result).toBe(hour)
  expect((await inPage((page) => page.intervals(250, 3))).result).toEqual([250, 500, 750])
  expect((await inPage((page) => page.intervals(0, 3))).result).toEqual([0.1, 0.2, 0.3])
})

async function graphsAlive(): Promise<number> {
  await Bun.sleep(1)
  Bun.gc(true)
  return heapStats().objectTypeCounts.ModuleGraph ?? 0
}
/** How many more than `before` stay. The engine can take many collections for that, so it gets time until there are fewer than `few`. */
async function graphsKept(before: number, few: number): Promise<number> {
  const end = performance.now() + COLLECTED_MS
  for (;;) {
    const kept = (await graphsAlive()) - before
    if (kept < few || performance.now() > end) return kept
  }
}

test(
  "a run that is over keeps no program for a joined signal, and calls none of its listeners",
  async () => {
    const runs = 20
    let ran = 0
    // A host that keeps the functions of a run doesn't keep the run.
    const kept: unknown[] = []
    const before = await graphsAlive()
    for (let run = 0; run < runs; run += 1) {
      const { verdict } = await inPage((page) => {
        kept.push(AbortSignal.abort, AbortSignal.any, EventTarget.prototype.addEventListener)
        page.joinInCircle(() => (ran += 1))
      })
      expect(verdict).toBe(Verdict.PASSED)
    }
    expect(ran).toBe(0)
    // The collector may still see the last few.
    expect(await graphsKept(before, runs / 2)).toBeLessThan(runs / 2)
    expect(kept).toHaveLength(3 * runs)
  },
  2 * COLLECTED_MS,
)

test("the end of a run calls nothing of a program that waits for a joined signal", async () => {
  const ran: string[] = []
  const { verdict } = await inPage((page) => page.pipeUntilJoined((what) => ran.push(what)))
  expect(verdict).toBe(Verdict.PASSED)
  await Bun.sleep(1)
  expect(ran).toEqual([])
})

test("AbortSignal.any refuses a wrong signal before it asks for the next", async () => {
  let ran = 0
  const { result } = await inPage((page) => page.joinWrong(() => (ran += 1)))
  expect(result).toBe("TypeError")
  expect(ran).toBe(0)
})

test("AbortSignal.timeout follows virtual time, also through AbortSignal.any", async () => {
  const { result } = await inPage((page) => page.abortAfter(1_500))
  expect(result).toEqual({ before: false, at: 1_500, reason: "TimeoutError" })
})

test("a scenario that nothing can finish fails with what it waits for", async () => {
  const { violation } = await inPage((page) => page.neverSettles())
  expect(violation).toMatchObject({ property: WorldProperty.PROGRESS, detail: "task in page#1" })
})

test("an unrelated timer does not hide a wait that nothing can end", async () => {
  const scenario = async (world: World) => {
    const page = world.spawn("page", program)
    void world.call(page, "ticking", (exports) => exports.intervals(10, Infinity))
    const stuck = world.call(page, "stuck", (exports) => exports.neverSettles())
    await world.within("the stuck call", 1_000, stuck)
  }
  const { violation } = await simulate(scenario)
  expect(violation).toMatchObject({
    property: WorldProperty.PROGRESS,
    cause: "the stuck call missed its deadline",
  })
  expect(violation?.detail).toContain("stuck in page#1")
})

test("a run that reaches its event limit is incomplete, not failed", async () => {
  const { verdict, violation } = await simulate(
    async (world) => {
      await world.call(world.spawn("page", program), "tick", (page) => page.intervals(1, Infinity))
    },
    { maxEvents: 100 },
  )
  expect(verdict).toBe(Verdict.INCOMPLETE)
  expect(violation).toBeUndefined()
})

test("a frozen actor runs nothing until it thaws, and its timers fire late", async () => {
  let woke = 0
  await simulate(async (world) => {
    const page = world.spawn("page", program)
    const other = world.spawn("other", program)
    const sleeping = world.call(page, "sleep", (exports) => exports.sleep(10))
    await world.call(other, "settle", (exports) => exports.sleep(5))
    world.freeze(page)
    await world.call(other, "outlast", (exports) => exports.sleep(100))
    world.thaw(page)
    woke = await sleeping
  })
  expect(woke).toBe(105)
})

test("a killed actor answers nothing, and whoever called it hears why", async () => {
  let failure: unknown
  const { verdict } = await simulate(async (world) => {
    const page = world.spawn("page", program)
    const sleeping = world.call(page, "sleep", (exports) => exports.sleep(10))
    await world.call(page, "started", () => undefined)
    world.kill(page)
    await sleeping.catch((error: unknown) => (failure = error))
  })
  expect(verdict).toBe(Verdict.PASSED)
  expect(String(failure)).toBe("ActorKilledError: page#1 was killed")
})

test("a call to an actor that is already dead fails instead of waiting forever", async () => {
  let failure: unknown
  const { verdict } = await simulate(async (world) => {
    const page = world.spawn("page", program)
    await world.call(page, "started", () => undefined)
    world.kill(page)
    const late = world.call(page, "sleep", (exports) => exports.sleep(10))
    await late.catch((error: unknown) => (failure = error))
  })
  expect(verdict).toBe(Verdict.PASSED)
  expect(String(failure)).toBe("ActorKilledError: page#1 was killed")
})

test("an actor cut off in its own event does nothing more, and its caller hears it died", async () => {
  const effects: string[] = []
  let heard: unknown
  const { verdict } = await simulate(async (world) => {
    const page = world.spawn("page", program)
    const cut = () => world.cut(page)
    await world
      .call(page, "outlive", (exports) => exports.outlive(cut, effects))
      .catch((error: unknown) => (heard = error))
    // Long enough for the timer, had it been set.
    await world.call(world.spawn("other", program), "sleep", (exports) => exports.sleep(5))
  })
  expect(verdict).toBe(Verdict.PASSED)
  expect(effects).toEqual(["ActorKilledError"])
  expect(heard).toEqual(new ActorKilledError("page#1 was killed"))
})

test("an actor's timers count until they fire or are cleared", async () => {
  const timers: number[] = []
  await simulate(async (world) => {
    const page = world.spawn("page", program)
    const sleeping = world.call(page, "sleep", (exports) => exports.sleep(5))
    await world.call(page, "count", () => timers.push(world.resources(page).timers))
    await sleeping
    timers.push(world.resources(page).timers)
    await world.call(page, "intervals", (exports) => exports.intervals(1, 3))
    timers.push(world.resources(page).timers)
  })
  expect(timers).toEqual([1, 0, 0])
})
