/** The Workers for programs that bring JavaScript along: when a page has them, and what it tells them. All of its Workers are played. */
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { PageAdapter } from "../../../kernel/lane/adapters.ts"
import { makeBell, makeLane } from "../../../kernel/lane/layout.ts"
import type { FromLaneWorker, ToLaneWorker } from "../../../kernel/lane/messages.ts"
import { LANES } from "../../../kernel/lane/number.ts"
import { SystemImage } from "../../../kernel/late/system-image.ts"
import { CountedMemory } from "../../../kernel/page/counted-memory.ts"
import { System } from "../../../kernel/page/system.ts"
import { declareSharedMemoryPlatform } from "../../../memory/platform.ts"
import { SharedMemoryLedger } from "../../../memory/reservations.ts"
import { newStat } from "../core.ts"
import { swapGlobalWorker, useGlobalWorkerRestore } from "../../helpers/test-worker.ts"
import { PlayedLocks, PlayedWorker, playNoPrograms } from "./played.ts"

const LANE_WORKER = "/lane-worker.js"
const RUNNER = "/runner.js"
const BUN: PageAdapter = { name: "bun", url: "https://site.example/bun.js" }
const BASH: PageAdapter = { name: "bash", url: "https://site.example/bash.js" }

/** Each is ready at once, unless a test wants that the next one for lanes fails. */
const workers: SiteWorker[] = []
let failure: string | undefined
class SiteWorker extends PlayedWorker {
  readonly heard: unknown[] = []
  constructor(readonly url: string) {
    super()
    workers.push(this)
  }
  override postMessage(message?: object): void {
    this.heard.push(message)
    if (!message || !("setup" in message)) return
    const why = this.url === LANE_WORKER ? failure : undefined
    queueMicrotask(() =>
      why === undefined ? this.say({ ready: true }) : this.onerror!({ message: why }),
    )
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
  restore = playNoPrograms()
  swapGlobalWorker(SiteWorker)
})
afterEach(async () => {
  await system?.stop()
  restore()
})
async function boot() {
  const platform = declareSharedMemoryPlatform({ kind: "unbounded" })
  const ledger = new SharedMemoryLedger(platform)
  const errors: string[] = []
  system = await System.boot({
    locks: new PlayedLocks(),
    counted: new CountedMemory(ledger.openRuntime(platform)),
    onError: (error) => void errors.push(String(error)),
  })
  return { system, errors, reserved: (): number => ledger.snapshot().reservedBytes }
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
  expect([1, 2, 3, 4].map((ino) => adapted.of(file(ino)))).toEqual([1, 1, 2, 0])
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
test("a program whose adapter fails is told to `onError`, with the names of both", async () => {
  const { system, errors } = await boot()
  const lanes = await system.openLanes()
  for (const adapter of [BUN, BASH]) lanes.adapt(file(1), adapter)
  lastOf(LANE_WORKER).say({ refused: { program: "/usr/bin/bash", adapter: 2, why: "Error: no" } })
  expect(errors).toEqual([
    `Error: /usr/bin/bash can't run, because its adapter bash (${BASH.url}) failed: Error: no`,
  ])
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
