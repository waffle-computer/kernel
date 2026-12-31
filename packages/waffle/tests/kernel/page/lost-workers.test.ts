/** A Worker that the browser has ended without a word. The tables are real, and the Workers and the browser's locks are played. */
import { WorkerJobs } from "../worker-jobs.ts"
import { createHost } from "../processes.ts"
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { Making } from "../../../kernel/core/making.ts"
import { makeLane } from "../../../kernel/lane/layout.ts"
import { Processes } from "../../../kernel/lane/processes.ts"
import { fillWaiting } from "../../../kernel/late/filled.ts"
import { workerOn } from "./beside.ts"
import { OtherBuild, OtherLocks } from "../../../kernel/page/needs-reload.ts"
import { System, type SystemOptions } from "../../../kernel/page/system.ts"
import { CountedMemory } from "../../../kernel/page/memory/counted-memory.ts"
import { defaultSharedMemoryPlatform } from "../../../memory/platform.ts"
import { SharedMemoryLedger } from "../../../memory/reservations.ts"
import { isTaken, type Locks } from "../../../store/disk/web-locks.ts"
import { HOME, LANES, P, ProcState } from "../../../kernel/tables/layout.ts"
import { ALL_ROOM, needs, memoryCalls } from "../given-memory.ts"
import { holderOf, LockKeeper } from "../lock-keeper.ts"
import { BROKEN, noteBroken, uncaughtIn } from "./broken-note.ts"
import { PlayedClock, PlayedLocks, PlayedWorker, playNoPrograms } from "./played.ts"
import { besideOf, chosenCore, workerOf } from "./systems.ts"
import { chooseForFile } from "../scene.ts"
import { auditSystem } from "../audit/kernel.ts"

await chooseForFile(afterAll)

const SECOND = 1
/** So long nothing happens by itself. */
const QUIET_MS = 20
/** So long the page waits for the first word of a Worker. */
const SILENT_MS = 100
const READY = { data: { ready: true } }
const HERE = { data: { here: true } }

let restore = (): void => {}
let system: System
let workers: PlayedWorker[]
let failures: string[]
beforeEach(() => {
  restore = playNoPrograms()
  workers = []
  failures = []
})
afterEach(async () => {
  await system.stop()
  restore()
})
const until = async (isTrue: () => boolean): Promise<void> => {
  while (!isTrue()) await Bun.sleep(1)
}
/** The page finds its lock free: it has ended since, or has its lock among others that have the same names. */
async function sayHereUnseen(worker: PlayedWorker, number: number): Promise<void> {
  const { lockName } = system.remotes.get(number)!
  worker.vanish()
  while (await isTaken(PlayedLocks.ofPage!, lockName)) await Bun.sleep(1)
  worker.onmessage!(HERE)
}
/** The Worker that the page starts as number `count` can take programs. */
async function ready(count: number): Promise<void> {
  await until(() => workers.length >= count)
  workers[count - 1]!.onmessage!(READY)
}
interface Start extends Partial<SystemOptions> {
  /** The last Worker is the one that answers lanes. */
  readonly withLanes?: boolean
}
/** With two Workers for programs, or as many as `warm` says. */
async function boot({
  locks = new PlayedLocks(),
  withLanes = false,
  ...options
}: Start = {}): Promise<void> {
  const program = (): Worker => {
    const worker = new PlayedWorker()
    workers.push(worker)
    return worker as unknown as Worker
  }
  const booting = System.boot({
    ...chosenCore,
    warm: 2,
    workers: 2,
    locks,
    sources: { program, lanes: program, runner: program },
    onError: (error) => failures.push(String(error)),
    ...options,
  })
  const { warm = 2 } = options
  for (let worker = 1; worker <= warm; worker++) await ready(worker)
  system = await booting
  if (!withLanes) return
  const opening = system.openLanes()
  await ready(warm + 1)
  await opening
}
/** Only the first Worker for programs, and beside it perhaps the one that answers lanes. */
const FEWEST: Partial<SystemOptions> = { warm: 1, workers: 1 }
const KINDS: readonly [string, number, Start][] = [
  ["only Worker for programs", HOME, FEWEST],
  ["Worker that answers lanes", LANES, { ...FEWEST, withLanes: true }],
]
const numbers = (): number[] => Array.from(system.remotes.keys()).toSorted((a, b) => a - b)
const lost = (number: number): string =>
  `Error: Worker ${number} has ended by itself, and its programs with it`
/** What a call to the first Worker comes to. */
const answered = (): Promise<string> =>
  system.call("compileAhead", ["/bin/tool"]).then(
    () => "an answer",
    (error: Error) => error.message,
  )

test("a call to the first Worker fails when the browser ends it, and the next one reaches another Worker", async () => {
  await boot()
  const call = answered()
  workers[HOME]!.vanish()
  expect(await call).toBe("Worker 0 was ended")
  expect(await answered()).toBe("there is no Worker 0 now")
  await ready(3)
  await until(() => system.remotes.get(HOME)?.works === true)
  const next = answered()
  workers[2]!.onmessage!({ data: { id: 1, value: "" } })
  expect(await next).toBe("an answer")
  expect({ failures, numbers: numbers() }).toEqual({
    failures: [lost(HOME)],
    numbers: [HOME, SECOND],
  })
})
test("a Worker that ends with the kernel's lock in its hand gives it back, and its programs end", async () => {
  await boot()
  const inside = workerOf(system, SECOND)
  new WorkerJobs(inside).begin()
  const slot = createHost(inside)
  new LockKeeper(system, SECOND).take()
  workers[SECOND]!.vanish()
  await until(() => !system.remotes.has(SECOND) && holderOf(system) === 0)
  expect(system.kernel.proc(slot, P.State)).not.toBe(ProcState.Running)
  expect(await auditSystem(system)).toEqual([])
  expect(failures).toEqual([lost(SECOND)])
})
/** The second Worker finds a broken table and is gone with the lock. It has only left a note and woken the page. */
function findBroken(): void {
  const inside = workerOf(system, SECOND)
  new LockKeeper(system, SECOND).take()
  noteBroken(inside)
  inside.broken.found()
}
const ended = (): boolean[] => workers.map(({ isEnded }) => isEnded)
test("a Worker is gone with the lock after it has found a broken table, and the page ends the system without the lock", async () => {
  const broken: string[] = []
  await boot({ onBroken: ({ message }) => broken.push(message) })
  findBroken()
  await until(() => failures.length > 0)
  expect(workers.map(({ isEnded }) => isEnded)).toEqual([true, true])
  // It says that something may be unsaved.
  expect(await system.stop()).toBe(false)
  expect(await answered()).toBe(BROKEN)
  expect({ broken, failures, holder: holderOf(system) }).toEqual({
    broken: [BROKEN],
    failures: [`Error: ${BROKEN}`],
    holder: SECOND + 1,
  })
})
test("a page that can start no Worker any more hears of a broken table too", async () => {
  const reloads: string[] = []
  await boot({ onNeedsReload: ({ message }) => reloads.push(message) })
  workers[HOME]!.vanish()
  await until(() => workers.length === 3)
  workers[2]!.onmessage!({ data: { otherBuild: true } })
  await until(() => reloads.length > 0)
  findBroken()
  await until(() => failures.includes(`Error: ${BROKEN}`))
  expect(await system.stop()).toBe(false)
})
test("a Worker that waits to be ended ends too when whoever has the lock has found a broken table", async () => {
  await boot()
  new LockKeeper(system, SECOND).take()
  const killing = system.kill(HOME).catch(String)
  await Bun.sleep(QUIET_MS)
  expect(ended()).toEqual([false, false])
  noteBroken(system.kernel)
  expect(await killing).toBe(`Error: ${BROKEN}`)
  expect({ ended: ended(), failures }).toEqual({
    ended: [true, true],
    failures: [`Error: ${BROKEN}`],
  })
})
test("it ends also when the page finds that only as it begins to end it, and whoever waits for its answer hears of the end", async () => {
  await boot()
  const call = answered()
  noteBroken(system.kernel)
  expect(await system.kill(HOME).catch(String)).toBe(`Error: ${BROKEN}`)
  expect(await call).toBe("Worker 0 was ended")
  expect({ ended: ended(), failures }).toEqual({
    ended: [true, true],
    failures: [`Error: ${BROKEN}`],
  })
})
test("the page kills a program behind a lane, and only the app hears that a table is broken", async () => {
  await boot()
  const inside = workerOf(system, SECOND)
  new WorkerJobs(inside).begin()
  const pid = system.kernel.proc(createHost(inside), P.Pid)
  const processes = new Processes(system.kernel, new AbortController().signal)
  new LockKeeper(system, SECOND).take()
  const uncaught = await uncaughtIn(async () => {
    processes.kill(processes.of(pid))
    noteBroken(system.kernel)
    await until(() => failures.length > 0)
  })
  expect({ uncaught, failures }).toEqual({ uncaught: [], failures: [`Error: ${BROKEN}`] })
})
test.each([
  ["the first Worker", HOME, 0],
  ["the Worker that answers lanes", LANES, 2],
])(
  "%s can't be started again, and only the app hears that a table is broken",
  async (_who, number, place) => {
    await boot({ withLanes: true })
    workers[place]!.vanish()
    await until(() => workers.length === 4)
    // The Worker that finds it comes just after this page has looked for the last time.
    const { kernel } = system
    const allow = kernel.allow.bind(kernel)
    spyOn(kernel, "allow").mockImplementationOnce((...given) => {
      allow(...given)
      noteBroken(kernel)
    })
    const uncaught = await uncaughtIn(async () => {
      workers[3]!.onerror!({ message: "no script" })
      await until(() => failures.includes(`Error: ${BROKEN}`))
    })
    expect({ uncaught, failures }).toEqual({
      uncaught: [],
      failures: [lost(number), `Error: ${BROKEN}`],
    })
  },
)
test("what was kept for forks in it is free again", async () => {
  await boot()
  const { kernel } = system
  for (const [number, pages] of [
    [HOME, 7],
    [SECOND, 10],
  ] as const) {
    const inside = workerOf(system, number)
    new WorkerJobs(inside).begin()
    expect(memoryCalls(inside).keepMemory(createHost(inside), needs({ pages }), ALL_ROOM)).toBe(
      true,
    )
  }
  expect(kernel.sharedHeld()).toBe(17)
  workers[SECOND]!.vanish()
  await until(() => kernel.sharedHeld() !== 17)
  expect(kernel.sharedHeld()).toBe(7)
  expect(await auditSystem(system)).toEqual([])
})
test("the Worker that answers lanes is started again when the browser ends it", async () => {
  await boot({ withLanes: true })
  workers[2]!.vanish()
  await ready(4)
  await until(() => system.remotes.get(LANES)?.works === true)
  expect({ failures, numbers: numbers() }).toEqual({
    failures: [lost(LANES)],
    numbers: [HOME, SECOND, LANES],
  })
})
test.each([
  ["with other locks than the page", { otherLocks: true }, new OtherLocks()],
  ["of another build", { otherBuild: true }, new OtherBuild("the Worker for one program")],
])(
  "a program's Worker %s asks for a reload once, and then the page makes none",
  async (_what, said, news) => {
    const reloads: string[] = []
    await boot({
      withLanes: true,
      onNeedsReload: ({ message }) => reloads.push(message),
    })
    const others = workers.length
    const want = (wanted: number): void => {
      const init = {
        lane: makeLane(system.bell!.words.buffer as SharedArrayBuffer),
        port: new MessageChannel().port2,
      }
      workers[2]!.onmessage!({ data: { wanted, init } })
    }
    for (const wanted of [0, 1]) want(wanted)
    for (const runner of workers.slice(others)) runner.onmessage!({ data: said })
    await until(() => reloads.length > 0)
    want(2)
    await Bun.sleep(QUIET_MS)
    expect(reloads).toEqual([news.message])
    expect(workers.slice(others).map(({ isEnded }) => isEnded)).toEqual([true, true])
    expect(failures).toEqual([])
  },
)
test.each(KINDS)(
  "the %s whose lock the page can't see asks for a reload once it has said that it lives",
  async (_kind, number, options) => {
    const reloads: string[] = []
    await boot({ ...options, onNeedsReload: ({ message }) => reloads.push(message) })
    const { length } = workers
    workers.at(-1)!.vanish()
    await until(() => workers.length > length)
    const next = workers.at(-1)!
    const answers = spyOn(next, "postMessage")
    await sayHereUnseen(next, number)
    await until(() => answers.mock.calls.length > 0)
    expect(answers.mock.calls).toEqual([[{ goAhead: false }]])
    expect(reloads).toEqual([])
    next.onmessage!({ data: { otherLocks: true } })
    await until(() => reloads.length > 0)
    await Bun.sleep(QUIET_MS)
    expect(reloads).toEqual([new OtherLocks().message])
    expect([workers.length, next.isEnded, failures]).toEqual([length + 1, true, [lost(number)]])
  },
)
test("a Worker goes ahead once the page has found its lock", async () => {
  await boot(FEWEST)
  workers[HOME]!.vanish()
  await until(() => workers.length === 2)
  const next = workers[1]!
  const answers = spyOn(next, "postMessage")
  next.onmessage!(HERE)
  await until(() => answers.mock.calls.length > 0)
  expect(answers.mock.calls).toEqual([[{ goAhead: true }]])
  expect(system.remotes.get(HOME)?.works).toBe(false)
  next.onmessage!(READY)
  await until(() => system.remotes.get(HOME)?.works === true)
})
test("the page asks for the lock of a Worker once in its life, because each time can cost a page that is just left", async () => {
  const asked: string[] = []
  const all = new PlayedLocks()
  const locks: Locks = {
    request: (name, options, use) => {
      asked.push(name)
      return all.request(name, options, use)
    },
  }
  await boot({ ...FEWEST, locks })
  workers[HOME]!.vanish()
  await until(() => workers.length === 2)
  const { lockName } = system.remotes.get(HOME)!
  workers[1]!.onmessage!(HERE)
  await until(() => asked.includes(lockName))
  await Bun.sleep(QUIET_MS)
  workers[1]!.onmessage!(READY)
  await until(() => system.remotes.get(HOME)?.works === true)
  await system.kill(HOME)
  expect(asked.filter((name) => name === lockName)).toHaveLength(1)
})
test("a Worker of another build asks for a reload, and then the page starts none", async () => {
  const reloads: string[] = []
  await boot({ onNeedsReload: ({ message }) => reloads.push(message) })
  workers[SECOND]!.vanish()
  await until(() => !system.remotes.has(SECOND))
  workers[HOME]!.vanish()
  await until(() => workers.length === 3)
  workers[2]!.onmessage!({ data: { otherBuild: true } })
  await until(() => reloads.length > 0)
  await Bun.sleep(QUIET_MS)
  const why = new OtherBuild("Worker 0").message
  expect(reloads).toEqual([why])
  await expect(system.openLanes()).rejects.toThrow(why)
  expect({ count: workers.length, isEnded: workers[2]!.isEnded }).toEqual({
    count: 3,
    isEnded: true,
  })
  expect(failures).toEqual([lost(SECOND)])
})
test.each([
  ["it says a word", () => {}],
  ["the page looks for its lock", (worker: PlayedWorker) => worker.onmessage!(HERE)],
])(
  "a program's Worker that ends before %s is given up, and the next one may take longer",
  async (_when, say) => {
    const reloads: string[] = []
    await boot({
      withLanes: true,
      startLimit: { limitMs: SILENT_MS },
      onNeedsReload: ({ message }) => reloads.push(message),
    })
    const [lanes, others] = [workers[2]!, workers.length]
    const answers = spyOn(lanes, "postMessage")
    const lane = makeLane(system.bell!.words.buffer as SharedArrayBuffer)
    const tookMs: number[] = []
    for (const wanted of [0, 1]) {
      const from = performance.now()
      lanes.onmessage!({ data: { wanted, init: { lane, port: new MessageChannel().port2 } } })
      const runner = workers[others + wanted]!
      runner.vanish()
      say(runner)
      await until(() => answers.mock.calls.length > wanted)
      tookMs.push(performance.now() - from)
    }
    expect(answers.mock.calls).toEqual([0, 1].map((lost) => [{ lost, hasLived: false }]))
    expect(workers.slice(others).map(({ isEnded }) => isEnded)).toEqual([true, true])
    // A timer may be a little early.
    expect(tookMs.map((ms, i) => ms >= SILENT_MS * 2 ** i * 0.8)).toEqual([true, true])
    // Nobody has said that it has other locks.
    expect([failures, reloads]).toEqual([[], []])
  },
)
test("a Worker that the page ends is not reported, nor are those of a system that ends", async () => {
  await boot()
  await system.kill(SECOND)
  await system.stop()
  await Bun.sleep(QUIET_MS)
  expect(failures).toEqual([])
  expect(workers).toHaveLength(2)
})
test("a Worker that ends in the moment in which its system ends is not replaced", async () => {
  await boot()
  workers[SECOND]!.vanish()
  const stopping = system.stop()
  workers[HOME]!.vanish()
  await stopping
  await Bun.sleep(QUIET_MS)
  expect(failures).toEqual([])
  expect(workers).toHaveLength(2)
})
test("a browser that ends the page's wait for a lock says nothing about the Worker", async () => {
  const all = new PlayedLocks()
  const ends: (() => void)[] = []
  const asked = new Set<string>()
  // As WebKit does when it suspends the page.
  const locks: Locks = {
    request: (name, options, use) => {
      asked.add(name)
      const suspended = Promise.withResolvers<never>()
      ends.push(() => suspended.reject(new DOMException("suspended", "AbortError")))
      return Promise.race([all.request(name, options, use), suspended.promise])
    },
  }
  await boot({ locks })
  asked.clear()
  for (const end of ends.splice(0)) end()
  await until(() => numbers().every((number) => asked.has(system.remotes.get(number)!.lockName)))
  expect({ failures, numbers: numbers() }).toEqual({ failures: [], numbers: [HOME, SECOND] })
  workers[SECOND]!.vanish()
  await until(() => failures.length > 0)
  expect(failures).toEqual([lost(SECOND)])
})
test("an error in a Worker that goes on is reported", async () => {
  await boot()
  workers[SECOND]!.onerror!({ message: "RangeError: boom" })
  expect(failures).toHaveLength(1)
  expect(failures[0]).toContain("RangeError: boom")
  expect(numbers()).toEqual([HOME, SECOND])
})

const SHORT_MS = 250
const LONGEST_MS = 10_000

type Say = (worker: PlayedWorker, number: number) => void | Promise<void>
/** Ends Workers of a system that has a played clock, and looks how long it waits before it starts the next one. */
class Losses {
  readonly clock = new PlayedClock()
  private readonly kills = spyOn(system, "kill")
  /** Workers that there were when the last one ended. */
  private before = 0
  constructor(private readonly number: number) {}
  /** The page looks at what it has to do now and then, and always when somebody asks for a Worker. */
  private async look(): Promise<void> {
    const { looks } = this.clock
    new WorkerJobs(system.kernel).demandWorker()
    await until(() => this.clock.looks > looks)
  }
  /** Until the page is done with the last one of this number, which `end` ends. */
  async lose(): Promise<void> {
    const { length } = this.kills.mock.calls
    this.before = workers.length
    workers.at(-1)!.vanish()
    await until(() => this.kills.mock.calls.length > length)
    await this.kills.mock.results.at(-1)!.value
  }
  /** The last one says something else than that it is ready. */
  async failStart(say: Say): Promise<void> {
    this.before = workers.length
    const { length } = this.kills.mock.results
    await say(workers.at(-1)!, this.number)
    await until(() => !system.remotes.has(this.number))
    // Only a silent one has to be ended.
    await this.kills.mock.results.at(length)?.value
    await Bun.sleep(0)
  }
  /** How far the clock has to go on until there is another Worker. */
  async pause(): Promise<number> {
    const start = this.clock.now
    await this.look()
    while (workers.length === this.before && this.clock.now - start < 2 * LONGEST_MS) {
      this.clock.now += SHORT_MS
      await this.look()
    }
    return this.clock.now - start
  }
  async ready(): Promise<void> {
    workers.at(-1)!.onmessage!(READY)
    await until(() => system.remotes.get(this.number)?.works === true)
  }
  end(): void {
    this.clock.end()
  }
}
const inRow = (count: number, reason: string): string =>
  `Error: ${count} Workers in a row have ended or could not be started. The last one: ${reason}`

test.each(KINDS)(
  "when each new %s ends at once, the pause before the next one grows, and few of them are reported",
  async (_kind, number, options) => {
    await boot(options)
    const losses = new Losses(number)
    try {
      const pauses: number[] = []
      for (let count = 0; count < 8; count++) {
        await losses.lose()
        pauses.push(await losses.pause())
        await losses.ready()
      }
      expect(pauses).toEqual([SHORT_MS, 500, 1000, 2000, 4000, 8000, LONGEST_MS, LONGEST_MS])
      const reason = lost(number).replace("Error: ", "")
      expect(failures).toEqual([lost(number), inRow(7, reason), inRow(8, reason)])
      // This one lives for long.
      losses.clock.now += LONGEST_MS + 1
      await losses.lose()
      expect(await losses.pause()).toBe(SHORT_MS)
      expect(failures.slice(3)).toEqual([lost(number)])
    } finally {
      losses.end()
    }
  },
)
/** Long enough for a Worker that says something. */
const LIMIT_MS = 200
const FAILURES: readonly [string, Say][] = [
  ["breaks down", (worker) => worker.onerror!({ message: "RangeError: Out of memory" })],
  ["stays silent", () => {}],
  ["ends before the page looks for its lock", sayHereUnseen],
]
const FAILED_KINDS = KINDS.flatMap(([kind, number, options]) =>
  FAILURES.map(([what, say]) => [kind, what, { number, options, say }] as const),
)
test.each(FAILED_KINDS)(
  "the %s comes back after a pause also when the first one that is to replace it %s",
  async (_kind, _what, { number, options, say }) => {
    await boot({ ...options, startLimit: { limitMs: LIMIT_MS } })
    const losses = new Losses(number)
    try {
      await losses.lose()
      const pauses = [await losses.pause()]
      await losses.failStart(say)
      pauses.push(await losses.pause())
      await losses.ready()
      expect(pauses).toEqual([SHORT_MS, 500])
      expect(failures).toEqual([lost(number)])
    } finally {
      losses.end()
    }
  },
)
test.each([
  ["breaks down", (worker: PlayedWorker) => worker.onerror!({ message: "boom" }), "Worker 0: boom"],
  [
    "has other locks than the page",
    (worker: PlayedWorker) => worker.onmessage!({ data: { otherLocks: true } }),
    new OtherLocks().message,
  ],
])("a call to a Worker that %s while it starts fails", async (_what, say, reason) => {
  await boot(FEWEST)
  const losses = new Losses(HOME)
  try {
    await losses.lose()
    await losses.pause()
    const call = answered()
    await losses.failStart(say)
    expect(await call).toBe(reason)
  } finally {
    losses.end()
  }
})
const LATE = { bytes: new Uint8Array([1]), source: new Int32Array(8).fill(1) }
const WITH_LATE: Partial<SystemOptions> = { supplier: { contents: async () => LATE.bytes } }
/** Somebody wants a file whose contents have just come. */
async function bringLate(
  signal = new AbortController().signal,
  beside = besideOf(system),
): Promise<number> {
  const { bytes, source } = LATE
  beside.make([{ kind: Making.LATER, path: "/late", mode: 0o644, size: bytes.length, source }])
  return system.pending.bringContents(beside.world.rowOf("/late"), source, signal)
}
/** The Worker is asked to write them, and has. */
async function fill(worker: PlayedWorker): Promise<void> {
  await until(() => worker.asked.length > 0)
  const { id, op } = worker.asked[0]!
  expect(op).toBe("fillPending")
  worker.onmessage!({ data: { id, value: 0 } })
}
test("while the first Worker is away, another one writes contents that come late", async () => {
  await boot(WITH_LATE)
  const losses = new Losses(HOME)
  try {
    workers[HOME]!.vanish()
    await until(() => !system.remotes.has(HOME))
    const brought = bringLate()
    await fill(workers[SECOND]!)
    expect(await brought).toBe(0)
  } finally {
    losses.end()
  }
})
test("contents that come late wait for the next Worker when there is none, also for more than a second", async () => {
  await boot({ ...FEWEST, ...WITH_LATE })
  const losses = new Losses(HOME)
  try {
    await losses.lose()
    const calls = spyOn(system, "call")
    const brought = bringLate()
    // Twenty times in a second.
    await until(() => calls.mock.calls.length > 20)
    await losses.pause()
    await losses.ready()
    await fill(workers.at(-1)!)
    expect(await brought).toBe(0)
  } finally {
    losses.end()
  }
})
test("contents that nobody wants any more wait for no Worker", async () => {
  await boot({ ...FEWEST, ...WITH_LATE })
  const losses = new Losses(HOME)
  const wish = new AbortController()
  try {
    await losses.lose()
    const calls = spyOn(system, "call")
    const brought = bringLate(wish.signal)
    await until(() => calls.mock.calls.length > 0)
    wish.abort()
    await expect(brought).rejects.toThrow("there is no Worker 0 now")
  } finally {
    losses.end()
  }
})

test("a file for a replacement Worker waits for welcome and reaches it once", async () => {
  await boot({ ...FEWEST, ...WITH_LATE })
  const losses = new Losses(HOME)
  try {
    await losses.lose()
    await losses.pause()
    const next = workers.at(-1)!
    const sent = spyOn(next, "postMessage")
    const calls = spyOn(system, "call")
    const beside = besideOf(system)
    const brought = bringLate(undefined, beside).catch((error: unknown) => error)
    await until(() => calls.mock.calls.length > 0)
    expect(next.asked).toEqual([])
    const world = workerOn(system.memory, system.at, HOME, [])
    world.kernel.begin()
    await losses.ready()
    await until(() => next.asked.length > 0)
    const { id, op } = next.asked[0]!
    const row = beside.world.rowOf("/late")
    const { source, bytes } = LATE
    expect(op).toBe("fillPending")
    expect(sent.mock.calls).toEqual([[{ id, op, args: [row, source, bytes] }]])
    const value = await fillWaiting(world.kernel.core!, world.files, row, source, bytes)
    next.onmessage!({ data: { id, value } })
    expect(await brought).toBe(0)
    expect(beside.root.read("/late")).toEqual(bytes)
    expect(next.asked).toHaveLength(1)
  } finally {
    losses.end()
  }
})

test("a file cancelled while waiting for welcome is never posted", async () => {
  await boot({ ...FEWEST, ...WITH_LATE })
  const losses = new Losses(HOME)
  const wish = new AbortController()
  try {
    await losses.lose()
    await losses.pause()
    const calls = spyOn(system, "call")
    const brought = bringLate(wish.signal).catch((error: unknown) => error)
    await until(() => calls.mock.calls.length > 0)
    const reason = new Error("no longer needed")
    wish.abort(reason)
    await losses.ready()
    await Bun.sleep(0)
    expect(workers.at(-1)!.asked).toEqual([])
    expect(await brought).toBe(reason)
  } finally {
    losses.end()
  }
})

test("a call waiting for welcome cannot follow a reused Worker number", async () => {
  await boot(FEWEST)
  const losses = new Losses(HOME)
  try {
    await losses.lose()
    await losses.pause()
    const second = workers.at(-1)!
    const remote = system.remotes.get(HOME)!
    // End it after welcome, before the waiting call can use it.
    const ending = remote.ready.then(() => system.kill(HOME))
    const call = answered()
    second.onmessage!(READY)
    await ending
    expect(remote.works).toBe(true)
    const starting = system.start(HOME)
    await ready(3)
    await starting
    expect(await call).toBe("Worker 0 was ended")
    expect(second.asked).toEqual([])
    expect(workers.at(-1)!.asked).toEqual([])
  } finally {
    losses.end()
  }
})

test("a shutdown ends a call still waiting for welcome without sending it", async () => {
  await boot(FEWEST)
  const losses = new Losses(HOME)
  try {
    await losses.lose()
    await losses.pause()
    const call = answered()
    await system.stop()
    expect(await call).toBe("this system was given up")
    expect(workers.at(-1)!.asked).toEqual([])
  } finally {
    losses.end()
  }
})

test("a call waiting for welcome hears why a broken table ended the system", async () => {
  await boot(FEWEST)
  const losses = new Losses(HOME)
  try {
    await losses.lose()
    await losses.pause()
    const call = answered()
    noteBroken(system.kernel)
    system.kernel.broken.found()
    expect(await call).toBe(BROKEN)
    expect(workers.at(-1)!.asked).toEqual([])
  } finally {
    losses.end()
  }
})

test("a throwing send leaves only the other call keeping an idle Worker alive", async () => {
  let turns = 0
  await boot({ restMs: 0, supplier: { look: () => turns++ } })
  const look = async (): Promise<void> => {
    const before = turns
    system.kernel.demandWorker()
    await until(() => turns > before)
  }
  const second = workers[SECOND]!
  const ask = () => system.call("compileAhead", ["/bin/tool"], undefined, SECOND)
  const first = ask()
  const error = new RangeError("no memory for the message")
  spyOn(second, "postMessage").mockImplementationOnce(() => {
    throw error
  })
  await expect(ask()).rejects.toBe(error)
  workerOf(system, SECOND).begin()
  await look()
  await look()
  expect(second.isEnded).toBe(false)
  second.onmessage!({ data: { id: second.asked[0]!.id, value: "done" } })
  expect(await first).toBe("done")
  await look()
  await look()
  expect(system.remotes.has(SECOND)).toBe(false)
})

/** Count release checks by the name sent to each generation. Only the browser can tell when the last holder is gone. */
async function countedStart() {
  const locks = new PlayedLocks()
  const requests = spyOn(locks, "request")
  const platform = defaultSharedMemoryPlatform
  const ledger = new SharedMemoryLedger(platform)
  const counted = new CountedMemory(ledger.openRuntime(platform))
  await boot({ locks, counted, warm: 1 })
  const checks = (name: string): number =>
    requests.mock.calls.filter(([asked, options]) => asked === name && options.mode === "shared")
      .length
  const used = (): number => ledger.snapshot().reservedBytes
  expect(used()).toBeGreaterThan(0)
  return { checks, locks, used }
}

test("a failed setup that was never sent needs no release check", async () => {
  const { checks, used } = await countedStart()
  const error = new RangeError("no room for setup")
  let name = ""
  const send = spyOn(PlayedWorker.prototype, "postMessage").mockImplementationOnce(() => {
    name = system.remotes.get(SECOND)!.lockName
    throw error
  })
  try {
    await expect(system.start(SECOND)).rejects.toBe(error)
  } finally {
    send.mockRestore()
  }
  expect(name).not.toBe("")
  await system.stop()
  await until(() => used() === 0)
  expect(checks(name)).toBe(0)
})

test("failed replacements release their lock names before recovery, once per start", async () => {
  const { checks, used } = await countedStart()
  const names: string[] = []
  for (let attempt = 0; attempt < 3; attempt++) {
    const starting = system.start(SECOND)
    names.push(system.remotes.get(SECOND)!.lockName)
    workers.at(-1)!.onerror!({ message: "no script" })
    await expect(starting).rejects.toThrow("no script")
  }
  const recovery = system.start(SECOND)
  await ready(workers.length)
  await recovery
  expect(new Set(names).size).toBe(names.length)
  expect(names.map(checks)).toEqual([1, 1, 1])
  await system.stop()
  await until(() => used() === 0)
  expect(names.map(checks)).toEqual([1, 1, 1])
})

test("a failed replacement that still holds its lock keeps the memory charged", async () => {
  const { checks, locks, used } = await countedStart()
  const starting = system.start(SECOND)
  const name = system.remotes.get(SECOND)!.lockName
  const worker = workers.at(-1)!
  await until(() => locks.held.has(name))
  // Termination was requested. The browser has not finished it yet.
  spyOn(worker, "terminate").mockImplementationOnce(() => {})
  try {
    worker.onerror!({ message: "failed after setup" })
    await expect(starting).rejects.toThrow("failed after setup")
    expect(checks(name)).toBe(1)
    await system.stop()
    await Bun.sleep(0)
    expect(used()).toBeGreaterThan(0)
  } finally {
    worker.vanish()
  }
  await until(() => used() === 0)
})
