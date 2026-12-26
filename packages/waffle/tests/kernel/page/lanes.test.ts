/** The Workers for programs that bring JavaScript along: when a page has them, and what it tells them. All of its Workers are played. */
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { PageAdapter } from "../../../kernel/lane/adapters.ts"
import { makeBell, makeLane } from "../../../kernel/lane/layout.ts"
import type { FromLaneWorker, ToLaneWorker } from "../../../kernel/lane/messages.ts"
import { CORE_FILE, LANES_FILE } from "../../../kernel/core/source.ts"
import { LANES } from "../../../kernel/core.ts"
import { packStart } from "../../../kernel/worker/start-request.ts"
import { SystemImage } from "../../../kernel/late/system-image.ts"
import { CountedMemory } from "../../../kernel/page/counted-memory.ts"
import { System, type SystemOptions } from "../../../kernel/page/system.ts"
import { declareSharedMemoryPlatform } from "../../../memory/platform.ts"
import { SharedMemoryLedger } from "../../../memory/reservations.ts"
import { HOME, Kernel, newStat, NONE, PAGE_OWNER, Signal, startFor, versionOf } from "../core.ts"
import { buildOf, Core } from "../core/builds.ts"
import { coreFile, isInRust } from "../core/files.ts"
import { sourceOf } from "../core/source.ts"
import { swapGlobalWorker, useGlobalWorkerRestore } from "../../helpers/test-worker.ts"
import { PlayedClock, PlayedLocks, PlayedWorker, playNoPrograms } from "./played.ts"

const LANE_WORKER = "file:///lane-worker.js"
const RUNNER = "file:///runner.js"
/** Longer than between two looks of the page at its Workers. */
const LOOK_MS = 1000
const LONGEST_PAUSE_MS = 10_000
const LATER_LOOKS = 5
/** More than a Worker gets that ends no program. */
const MANY_LOOKS = 30
const BUN: PageAdapter = { name: "bun", url: "https://site.example/bun.js" }
const BASH: PageAdapter = { name: "bash", url: "https://site.example/bash.js" }

/** Each is ready at once, unless a test wants that the next one for lanes fails. */
const workers: SiteWorker[] = []
let failure: string | undefined
/** From now on Workers have other Web Locks than the page. */
let isCleared = false
/** From now on Workers for lanes don't say that they are ready. */
let isSlow = false
class SiteWorker extends PlayedWorker {
  readonly heard: unknown[] = []
  constructor(readonly url: string) {
    super()
    workers.push(this)
  }
  override postMessage(message?: object): void {
    super.postMessage(message)
    this.heard.push(message)
    if (message && "setup" in message) queueMicrotask(() => this.answer())
  }
  private answer(): void {
    if (this.url !== LANE_WORKER) return this.say({ ready: true })
    if (isSlow) return
    if (failure !== undefined) return this.onerror!({ message: failure })
    this.say(isCleared ? { otherLocks: true } : { ready: true })
  }
  say(data: FromLaneWorker): void {
    this.onmessage!({ data })
  }
}
const those = (url: string): SiteWorker[] => workers.filter((worker) => worker.url === url)
const lastOf = (url: string): SiteWorker => those(url).at(-1)!

useGlobalWorkerRestore(afterEach)
let restore = (): void => {}
let system: System | undefined
beforeEach(() => {
  workers.length = 0
  failure = undefined
  isCleared = isSlow = false
  restore = playNoPrograms()
  swapGlobalWorker(SiteWorker)
})
afterEach(async () => {
  await system?.stop()
  restore()
})
async function boot(options: Pick<SystemOptions, "core"> = {}) {
  const platform = declareSharedMemoryPlatform({ kind: "unbounded" })
  const ledger = new SharedMemoryLedger(platform)
  const errors: string[] = []
  const reloads: string[] = []
  system = await System.boot({
    locks: new PlayedLocks(),
    counted: new CountedMemory(ledger.openRuntime(platform)),
    onError: (error) => void errors.push(String(error)),
    onNeedsReload: (error) => void reloads.push(String(error)),
    ...options,
  })
  return { system, errors, reloads, reserved: (): number => ledger.snapshot().reservedBytes }
}
/** A file, as `adapt` wants to know it. */
function file(ino: number) {
  const stat = newStat()
  stat.ino = ino
  return stat
}

test("a page starts the Worker that answers with the first program that needs it, and only one", async () => {
  const { system } = await boot()
  expect(those(LANE_WORKER)).toEqual([])
  const [one, other] = await Promise.all([system.openLanes(), system.openLanes()])
  expect(one).toBe(other)
  expect(await system.openLanes()).toBe(one)
  expect(those(LANE_WORKER).length).toBe(1)
  expect(those(RUNNER)).toEqual([])
})
test("that Worker hears of each adapter once, and another one in its place of all", async () => {
  const { system } = await boot()
  const lanes = await system.openLanes()
  const first = lastOf(LANE_WORKER)
  first.heard.length = 0
  for (const [ino, adapter] of [BUN, BUN, BASH].entries()) lanes.adapt(file(ino + 1), adapter)
  const told = [BUN, BASH].map(({ url }, i) => ({ number: i + 1, url }))
  expect(first.heard).toEqual(told.map((adapter) => ({ adapter })))
  const { adapted } = new SystemImage(system.image)
  expect(
    [1, 2, 3, 4].map((ino) => adapted.of({ ...file(ino), version: versionOf(file(ino)) })),
  ).toEqual([1, 1, 2, 0])
  await system.kill(LANES)
  await system.start(LANES)
  const { lanes: setup } = lastOf(LANE_WORKER).heard[0] as Extract<ToLaneWorker, { setup: object }>
  expect(setup.adapters).toEqual(told)
})
test("when it can't start, whoever needs it and `onError` hear why, and the next one tries again", async () => {
  const { system, errors } = await boot()
  failure = "no such file"
  const tries = [system.openLanes(), system.openLanes()]
  for (const each of tries) await expect(each).rejects.toThrow("no such file")
  expect(errors.length).toBe(1)
  expect(errors[0]).toContain("no such file")
  expect(those(LANE_WORKER).length).toBe(1)
  failure = undefined
  await system.openLanes()
  expect(those(LANE_WORKER).length).toBe(2)
})
test.skipIf(!isInRust())(
  "a page with the core in Rust loads what makes their calls with the first program that needs it, and gives it to that Worker",
  async () => {
    const asked: string[] = []
    let isThere = false
    const bytesOf = buildOf(Core.RUST, coreFile)
    const { system, errors } = await boot({
      core: sourceOf(async (file) => {
        asked.push(file)
        if (file === LANES_FILE && !isThere) throw new Error("the server has it not")
        return bytesOf(file)
      }),
    })
    expect(asked).toEqual([CORE_FILE])
    await expect(system.openLanes()).rejects.toThrow("the server has it not")
    expect(errors.length).toBe(1)
    expect(those(LANE_WORKER)).toEqual([])
    isThere = true
    await system.openLanes()
    expect(asked).toEqual([CORE_FILE, LANES_FILE, LANES_FILE])
    const { lanes } = lastOf(LANE_WORKER).heard[0] as Extract<ToLaneWorker, { setup: object }>
    expect(lanes.module).toBeInstanceOf(WebAssembly.Module)
  },
)
test.skipIf(!isInRust())(
  "when the server doesn't have that file, each program that needs it is told, and other Workers start without a pause",
  async () => {
    const bytesOf = buildOf(Core.RUST, coreFile)
    const { system, errors } = await boot({
      core: sourceOf(async (file) => {
        if (file === LANES_FILE) throw new Error("the server has it not")
        return bytesOf(file)
      }),
    })
    const { room } = system.kernel
    expect(room).toBeGreaterThan(0)
    for (let program = 1; program <= 3; program++) {
      await expect(system.openLanes()).rejects.toThrow("the server has it not")
      expect(errors).toEqual(Array<string>(program).fill("Error: the server has it not"))
      expect(system.kernel.room).toBe(room)
    }
  },
)
/** Gives that Worker a program and kills it, which only this Worker can finish. Answers whether it has to. */
function giveAndKill({ kernel, memory, at }: System): boolean {
  const first = new Kernel(memory, at, HOME)
  first.begin()
  const start = packStart({
    path: "/usr/bin/bun",
    argv: ["bun"],
    env: {},
    cwd: "/",
    uid: 0,
    gid: 0,
    descriptors: [NONE, NONE, NONE],
  })
  const pid = startFor(kernel, kernel.createHost(PAGE_OWNER), start)
  const slot = first.nextJob()
  first.giveJob(slot, LANES, first.takeJob(slot))
  kernel.kill(pid, Signal.KILL)
  return kernel.dyingIn(LANES) === pid
}
/** After this time, the page looks at what it has to do. */
async function pass({ kernel }: System, clock: PlayedClock, ms: number): Promise<void> {
  const { looks } = clock
  clock.now += ms
  kernel.demandWorker()
  while (clock.looks === looks) await Bun.sleep(1)
  await Bun.sleep(1)
}
test("a Worker for lanes that ends no program is replaced, and only once when the site's data was cleared", async () => {
  const { system, errors, reloads } = await boot()
  const lanes = await system.openLanes()
  lanes.adapt(file(1), BUN)
  const clock = new PlayedClock()
  try {
    isCleared = true
    expect(giveAndKill(system)).toBe(true)
    while (those(LANE_WORKER).length < 2) await pass(system, clock, LOOK_MS)
    for (let look = 0; look < LATER_LOOKS; look++) await pass(system, clock, LONGEST_PAUSE_MS)
    expect(those(LANE_WORKER).map(({ isEnded }) => isEnded)).toEqual([true, true])
    expect(errors).toEqual([])
    expect(reloads.length).toBe(1)
  } finally {
    clock.end()
  }
})
test("a Worker for lanes that needs long to start is not taken for one that ends no program", async () => {
  const { system, errors } = await boot()
  const clock = new PlayedClock()
  try {
    isSlow = true
    const opening = system.openLanes()
    while (those(LANE_WORKER).length === 0) await Bun.sleep(1)
    expect(giveAndKill(system)).toBe(true)
    for (let look = 0; look < MANY_LOOKS; look++) await pass(system, clock, LOOK_MS)
    lastOf(LANE_WORKER).say({ ready: true })
    await opening
    expect([those(LANE_WORKER).length, lastOf(LANE_WORKER).isEnded, errors]).toEqual([1, false, []])
  } finally {
    clock.end()
  }
})
test("a page that needs a reload starts no Worker for lanes, whoever asks for one", async () => {
  const { system, errors, reloads } = await boot()
  failure = "no such file"
  await expect(system.openLanes()).rejects.toThrow(failure)
  expect(errors.splice(0).length).toBe(1)
  workers.length = 0
  isCleared = true
  failure = undefined
  for (let program = 0; program < 3; program++)
    await expect(system.openLanes()).rejects.toThrow("needs a reload")
  expect([those(LANE_WORKER).length, reloads.length, errors]).toEqual([1, 1, []])
})
test("a program whose adapter fails is told to `onError`, with the names of both", async () => {
  const { system, errors } = await boot()
  const lanes = await system.openLanes()
  for (const adapter of [BUN, BASH]) lanes.adapt(file(1), adapter)
  lastOf(LANE_WORKER).say({ refused: { program: "/usr/bin/bash", adapter: 2, why: "Error: no" } })
  expect(errors).toEqual([
    `Error: /usr/bin/bash can't run, because its adapter bash (${BASH.url}) failed: Error: no`,
  ])
})
test("when the browser can't load the Worker for a program, `onError` hears which file is missing", async () => {
  const { system, errors, reserved } = await boot()
  await system.openLanes()
  const before = reserved()
  const answers = lastOf(LANE_WORKER)
  const { port1, port2 } = new MessageChannel()
  answers.say({ wanted: 0, init: { lane: makeLane(makeBell()), port: port2 } })
  port1.close()
  // As browsers do it, without a reason.
  lastOf(RUNNER).onerror!({ message: "" })
  expect(errors).toEqual([
    `Error: the Worker for a program with an adapter: cannot load ${RUNNER}. The app has to serve it.`,
  ])
  expect(answers.heard.at(-1)).toEqual({ lost: 0, hasLived: false })
  expect(reserved()).toBe(before)
})
test("the memory of a program's lane counts until its Worker is ended", async () => {
  const { system, reserved } = await boot()
  await system.openLanes()
  const before = reserved()
  const lane = makeLane(makeBell())
  const { port1, port2 } = new MessageChannel()
  lastOf(LANE_WORKER).say({ wanted: 0, init: { lane, port: port2 } })
  port1.close()
  expect(reserved() - before).toBe(lane.control.byteLength + lane.window.byteLength)
  lastOf(LANE_WORKER).say({ spent: 0 })
  expect(reserved()).toBe(before)
  expect(lastOf(RUNNER).isEnded).toBe(true)
})
