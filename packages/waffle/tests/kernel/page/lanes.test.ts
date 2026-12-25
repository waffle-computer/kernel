/** The Workers for programs that bring JavaScript along: when a page has them, and what it tells them. All of its Workers are played. */
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { PageAdapter } from "../../../kernel/lane/adapters.ts"
import type { ConnectedProgram } from "../../../kernel/page/types/programs.ts"
import { makeBell, makeLane } from "../../../kernel/lane/layout.ts"
import type { Connection, FromLaneWorker, ToLaneWorker } from "../../../kernel/lane/messages.ts"
import { LANES } from "../../../kernel/core.ts"
import { packStart } from "../../../kernel/worker/start-request.ts"
import { SystemImage } from "../../../kernel/late/system-image.ts"
import { CountedMemory } from "../../../kernel/page/counted-memory.ts"
import { System } from "../../../kernel/page/system.ts"
import { declareSharedMemoryPlatform } from "../../../memory/platform.ts"
import { SharedMemoryLedger } from "../../../memory/reservations.ts"
import { holdLock } from "../../../store/disk/web-locks.ts"
import { HOME, Kernel, newStat, NONE, PAGE_OWNER, Signal, startFor } from "../core.ts"
import { swapGlobalWorker, useGlobalWorkerRestore } from "../../helpers/test-worker.ts"
import { PlayedClock, PlayedLocks, PlayedWorker, playNoPrograms } from "./played.ts"

const LANE_WORKER = "/lane-worker.js"
const RUNNER = "/runner.js"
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
async function boot() {
  const platform = declareSharedMemoryPlatform({ kind: "unbounded" })
  const ledger = new SharedMemoryLedger(platform)
  const errors: string[] = []
  const locks = new PlayedLocks()
  const reloads: string[] = []
  system = await System.boot({
    locks,
    counted: new CountedMemory(ledger.openRuntime(platform)),
    onError: (error) => void errors.push(String(error)),
    onNeedsReload: (error) => void reloads.push(String(error)),
  })
  return { system, locks, errors, reloads, reserved: (): number => ledger.snapshot().reservedBytes }
}
/** The Worker that answers wants one for a program, and has its end of the lane. */
function want(number: number) {
  const lane = makeLane(makeBell())
  const { port1, port2 } = new MessageChannel()
  lastOf(LANE_WORKER).say({ wanted: number, init: { lane, port: port2 } })
  port1.close()
  return { lane }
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
  const told = [BUN, BASH].map(({ url }, i) => ({ number: i + 1, url, connects: false }))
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
test("the memory of a program's lane counts until its Worker is ended", async () => {
  const { system, reserved } = await boot()
  await system.openLanes()
  const before = reserved()
  const { lane } = want(0)
  expect(reserved() - before).toBe(lane.control.byteLength + lane.window.byteLength)
  lastOf(LANE_WORKER).say({ spent: 0 })
  expect(reserved()).toBe(before)
  expect(lastOf(RUNNER).isEnded).toBe(true)
})

// Ports between the page and its programs

const PID = 7
const PARENT = 3
/** Microtasks and played locks. */
const settle = (): Promise<void> => Bun.sleep(5)

/** A page whose programs have a port. `connect` is told of each, and may do more. */
async function connecting(more: (program: ConnectedProgram) => void = () => {}) {
  const booted = await boot()
  const programs: ConnectedProgram[] = []
  const lanes = await booted.system.openLanes()
  const connect = (program: ConnectedProgram): void => {
    programs.push(program)
    more(program)
  }
  lanes.adapt(file(1), BASH)
  lanes.adapt(file(2), { ...BUN, connect })
  /** A Worker gets a program. */
  const begin = async (runner: number, pid = PID): Promise<SiteWorker> => {
    want(runner)
    const worker = lastOf(RUNNER)
    lastOf(LANE_WORKER).say({ starting: { runner, adapter: 2, pid, parentPid: PARENT } })
    await settle()
    return worker
  }
  /** Its lane is let go. */
  const spend = async (runner: number): Promise<void> => {
    lastOf(LANE_WORKER).say({ spent: runner })
    await settle()
  }
  return { ...booted, lanes, programs, begin, spend }
}
/** What the Worker heard after its lane. */
const answerTo = (worker: SiteWorker): Connection | undefined =>
  worker.heard[1] as Connection | undefined
/** As a real Worker does with it. Answers how it ends. */
async function takePort(locks: PlayedLocks, worker: SiteWorker) {
  const answer = answerTo(worker)
  if (!answer || "failed" in answer) throw new Error("there is no port")
  const giveBack = await holdLock(locks, answer.lock)
  return { port: answer.port, die: () => giveBack().then(settle) }
}

test("a program whose adapter has a `connect` gets a port, and the page the other end of it", async () => {
  const { programs, locks, begin } = await connecting()
  const { port } = await takePort(locks, await begin(0))
  const [{ port: ours, pid, parentPid, ended }] = programs as [ConnectedProgram]
  expect([programs.length, pid, parentPid, ended.aborted]).toEqual([1, PID, PARENT, false])
  const heard = Promise.withResolvers<unknown>()
  port.onmessage = ({ data }) => port.postMessage([data, "and back"])
  ours.onmessage = ({ data }) => heard.resolve(data)
  ours.postMessage("there")
  expect(await heard.promise).toEqual(["there", "and back"])
  ours.close()
})
test("each adapter has a `connect` of its own", async () => {
  const { lanes, programs, begin } = await connecting()
  const others: number[] = []
  lanes.adapt(file(3), { ...BASH, connect: ({ pid }) => void others.push(pid) })
  await begin(0)
  want(1)
  lastOf(LANE_WORKER).say({ starting: { runner: 1, adapter: 3, pid: PID + 1, parentPid: PID } })
  await settle()
  expect([programs.map(({ pid }) => pid), others]).toEqual([[PID], [PID + 1]])
})
test("the Worker that answers hears which adapters have one", async () => {
  await connecting()
  const told = lastOf(LANE_WORKER).heard.slice(-2) as { adapter: object }[]
  expect(told.map(({ adapter }) => adapter)).toEqual([
    { number: 1, url: BASH.url, connects: false },
    { number: 2, url: BUN.url, connects: true },
  ])
})
test("`ended` waits until the Worker is really gone, which can be long after it was ended", async () => {
  const { programs, locks, begin, spend } = await connecting()
  const worker = await begin(0)
  const { die } = await takePort(locks, worker)
  await spend(0)
  expect([worker.isEnded, programs[0]!.ended.aborted]).toEqual([true, false])
  await die()
  expect(programs[0]!.ended.aborted).toBe(true)
})
test("a page ends a program in one step, with its Worker first", async () => {
  const { programs, locks, begin, spend } = await connecting()
  const worker = await begin(0)
  const { die } = await takePort(locks, worker)
  const { heard } = lastOf(LANE_WORKER)
  heard.length = 0
  const [{ kill, ended }] = programs as [ConnectedProgram]
  kill()
  expect([worker.isEnded, heard]).toEqual([true, [{ killed: 0 }]])
  kill()
  await spend(0)
  expect(heard.length).toBe(1)
  expect(ended.aborted).toBe(false)
  await die()
  expect(ended.aborted).toBe(true)
})
test("a page can end a program before that has its port", async () => {
  const { programs, begin } = await connecting(({ kill }) => kill())
  const worker = await begin(0)
  expect(worker.isEnded).toBe(true)
  await settle()
  expect(programs[0]!.ended.aborted).toBe(true)
})
test("the next program of a process is connected only when the one before it is gone", async () => {
  const order: string[] = []
  const { programs, locks, begin, spend } = await connecting(({ pid, ended }) => {
    order.push(`starts ${pid}`)
    ended.addEventListener("abort", () => order.push(`ends ${pid}`))
  })
  const { die } = await takePort(locks, await begin(0))
  await spend(0)
  const next = await begin(1)
  // Nobody else waits for that.
  await begin(2, PID + 1)
  expect([programs.length, answerTo(next)]).toEqual([2, undefined])
  await die()
  expect(order).toEqual([`starts ${PID}`, `starts ${PID + 1}`, `ends ${PID}`, `starts ${PID}`])
  expect(answerTo(next)).toHaveProperty("port")
})
test("a program that is over before its turn is never connected, and neither is one in its place", async () => {
  const { system, programs, locks, begin, spend } = await connecting()
  const { die } = await takePort(locks, await begin(0))
  await spend(0)
  const waits = await begin(1)
  await system.kill(LANES)
  await system.start(LANES)
  want(1)
  await die()
  expect([programs.length, answerTo(waits), answerTo(lastOf(RUNNER))]).toEqual([
    1,
    undefined,
    undefined,
  ])
})
test("a `connect` that throws leaves the program without a port, and with the reason", async () => {
  const { programs, begin, spend } = await connecting(() => {
    throw new TypeError("not this one")
  })
  expect(answerTo(await begin(0))).toEqual({ failed: "TypeError: not this one" })
  await spend(0)
  expect(programs[0]!.ended.aborted).toBe(true)
})
test("the end of the system is the end of its programs, also of one that still waits for its port", async () => {
  const { system, programs, locks, begin } = await connecting()
  const first = await begin(0)
  const { die } = await takePort(locks, first)
  lastOf(LANE_WORKER).say({ spent: 0 })
  const waits = await begin(1)
  const other = await begin(2, PID + 1)
  await system.stop()
  await die()
  expect([first, waits, other].map(({ isEnded }) => isEnded)).toEqual([true, true, true])
  expect(answerTo(waits)).toBeUndefined()
  expect(programs.map(({ ended }) => ended.aborted)).toEqual([true, true])
})
