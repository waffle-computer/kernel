/** The Workers for programs that bring JavaScript along: when a page has them, and what it tells them. All of its Workers are played. */
import { HostSignals } from "../host-signals.ts"
import { ProgramStarts } from "../program-start.ts"
import { WorkerJobs } from "../worker-jobs.ts"
import { createHost, startFor, setProcessWord, endProcess, forkChild } from "../processes.ts"
import { afterAll, afterEach, beforeEach, expect, type Mock, spyOn, test } from "bun:test"
import type { PageAdapter } from "../../../kernel/lane/adapters.ts"
import type { ConnectedProgram } from "../../../kernel/page/types/programs.ts"
import { Handing } from "../../../kernel/lane/handing.ts"
import { L, makeBell, makeLane, Reply, Turn } from "../../../kernel/lane/layout.ts"
import type {
  Connection,
  FromLaneWorker,
  LaneSetup,
  RunnerSetup,
  RunnerWord,
  ToLaneWorker,
} from "../../../kernel/lane/messages.ts"
import { RuntimeFileError, RuntimeFileFailure } from "../../../core/control/runtime-file-error.ts"
import { CORE_FILE, LANES_FILE } from "../../../kernel/core/source.ts"
import { LANES, G, HOME, NONE, P, ProcState, Signal } from "../../../kernel/tables/layout.ts"
import { packStart } from "../../../kernel/worker/start-request.ts"
import { SystemImage } from "../../../kernel/late/system-image.ts"
import { CountedMemory } from "../../../kernel/page/memory/counted-memory.ts"
import { fetchModule } from "../../../kernel/page/first-core.ts"
import { urlOf } from "../../../kernel/page/runtime-files.ts"
import { System, type SystemOptions } from "../../../kernel/page/system.ts"
import { declareSharedMemoryPlatform } from "../../../memory/platform.ts"
import { SharedMemoryLedger } from "../../../memory/reservations.ts"
import { holdLock, type Locks } from "../../../store/disk/web-locks.ts"
import { LockKeeper } from "../lock-keeper.ts"
import { newStat } from "../../../kernel/tables/files.ts"
import { Over } from "../../../kernel/tables/apps.ts"
import { versionOf } from "../../../kernel/worker/task/program-facts.ts"
import type { GoAhead } from "../../../kernel/worker/start/seen.ts"
import { buildOf, Core } from "../core/builds.ts"
import { coreFile } from "../core/files.ts"
import { sourceOf } from "../core/source.ts"
import { chooseForFile } from "../scene.ts"
import { chosenCore, workerOf } from "./systems.ts"
import { collectGarbage } from "../../collect-garbage.ts"
import { holderAmong, RetentionProbe } from "../../precise-retainers.ts"
import { swapGlobalWorker, useGlobalWorkerRestore } from "../../helpers/test-worker.ts"
import { NotedClocks, PlayedClock, PlayedLocks, PlayedWorker, playNoPrograms } from "./played.ts"

await chooseForFile(afterAll)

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
/** The module for lanes is from another build, as the next Worker for them says. */
let notLinked: string | undefined
/** From now on Workers have other Web Locks than the page. */
let isCleared = false
/** From now on Workers for lanes don't say that they are ready. */
let isSlow = false
/** From now on no Worker says anything by itself. */
let isMute = false
class SiteWorker extends PlayedWorker {
  readonly heard: unknown[] = []
  /** What moved here with the first of these. */
  moved: readonly Transferable[] = []
  /** What the page has found when it looked for this one's lock. */
  readonly answers: boolean[] = []
  /** Ends one for a program. A script that computes can go on until then, although the page has ended it. */
  die = async (): Promise<void> => {}
  constructor(readonly url: string) {
    super()
    workers.push(this)
  }
  override postMessage(message: object = {}, moved: readonly Transferable[] = []): void {
    super.postMessage(message)
    if ("goAhead" in message) return this.hearAnswer(message as GoAhead)
    if (this.heard.length === 0) this.moved = moved
    this.heard.push(message)
    if ("setup" in message) queueMicrotask(() => this.answer())
  }
  private hearAnswer({ goAhead }: GoAhead): void {
    this.answers.push(goAhead)
    if (!goAhead) queueMicrotask(() => this.say({ otherLocks: true }))
  }
  private answer(): void {
    if (isMute) return
    if (this.url !== LANE_WORKER) return this.say({ ready: true })
    if (isSlow) return
    if (failure !== undefined) return this.onerror!({ message: failure })
    if (notLinked !== undefined) return this.say({ notLinked })
    this.say(isCleared ? { otherLocks: true } : { ready: true })
  }
  say(data: FromLaneWorker | RunnerWord): void {
    this.onmessage!({ data })
  }
  /** What one for a program does first. */
  async live(locks: Locks): Promise<void> {
    const { lockName } = this.heard[0] as RunnerSetup
    const giveBack = await holdLock(locks, lockName)
    this.die = () => giveBack().then(settle)
    this.say({ here: true })
    await settle()
  }
}
const urlOfFile = (file: string): string => urlOf(file).href
/** What the page has asked its server for. */
const fetched = (): readonly Parameters<typeof fetch>[] =>
  (fetch as unknown as Mock<typeof fetch>).mock.calls
/** Microtasks and played locks. */
const settle = (): Promise<void> => Bun.sleep(5)
const those = (url: string): SiteWorker[] => workers.filter((worker) => worker.url === url)
const lastOf = (url: string): SiteWorker => those(url).at(-1)!

useGlobalWorkerRestore(afterEach)
let restore = (): void => {}
let system: System | undefined
beforeEach(() => {
  workers.length = 0
  failure = notLinked = undefined
  isCleared = isSlow = isMute = false
  restore = playNoPrograms()
  swapGlobalWorker(SiteWorker)
})
afterEach(async () => {
  await system?.stop()
  restore()
})
async function boot(
  options: Partial<Pick<SystemOptions, "core" | "onError" | "laneHanding">> = {},
) {
  const platform = declareSharedMemoryPlatform({ kind: "unbounded" })
  const ledger = new SharedMemoryLedger(platform)
  const errors: string[] = []
  const locks = new PlayedLocks()
  const reloads: string[] = []
  system = await System.boot({
    ...chosenCore,
    locks,
    counted: new CountedMemory(ledger.openRuntime(platform)),
    onError: (error) => void errors.push(String(error)),
    onNeedsReload: (error) => void reloads.push(String(error)),
    ...options,
  })
  return { system, locks, errors, reloads, reserved: (): number => ledger.snapshot().reservedBytes }
}
/** The Worker that answers wants one for a program, and has its end of the lane. */
function want(number: number, port?: MessagePort) {
  const lane = makeLane(makeBell())
  lastOf(LANE_WORKER).say({ wanted: number, init: { lane, port } })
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
  expect(Boolean(system.core)).toBe(true)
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
  expect(
    [1, 2, 3, 4].map((ino) => adapted.of({ ...file(ino), version: versionOf(file(ino)) })),
  ).toEqual([1, 1, 2, 0])
  await system.kill(LANES)
  await system.start(LANES)
  const { lanes: setup } = lastOf(LANE_WORKER).heard[0] as Extract<ToLaneWorker, { setup: object }>
  expect(setup.adapters).toEqual(told)
})
test("an adapter that no file has any more is taken back, and has another number with the next file", async () => {
  const { system } = await boot()
  const lanes = await system.openLanes()
  const first = lastOf(LANE_WORKER)
  const { lanes: before } = first.heard[0] as Extract<ToLaneWorker, { setup: object }>
  first.heard.length = 0
  const numbered = (number: number) => ({ number, url: BUN.url, connects: false })
  const [one, other] = [1, 2].map((ino) => lanes.adapt(file(ino), BUN)!) as [() => void, () => void]
  one()
  one()
  await settle()
  expect(first.heard).toEqual([{ adapter: numbered(1) }])
  other()
  await settle()
  first.say({ unneeded: 1 })
  const again = lanes.adapt(file(3), BUN)!
  expect(first.heard.slice(1)).toEqual([{ unused: 1 }, { adapter: numbered(2) }])
  /** What a Worker in the place of that one is told. */
  const nextSetup = async () => {
    await system.kill(LANES)
    await system.start(LANES)
    const { lanes: setup } = lastOf(LANE_WORKER).heard[0] as Extract<
      ToLaneWorker,
      { setup: object }
    >
    return [setup.awaitsFirst, setup.adapters]
  }
  expect([before.awaitsFirst, before.adapters]).toEqual([true, []])
  expect(await nextSetup()).toEqual([false, [numbered(2)]])
  again()
  await settle()
  expect(lastOf(LANE_WORKER).heard.at(-1)).toEqual({ unused: 2 })
  expect(await nextSetup()).toEqual([false, []])
})
test("a file that gets other contents keeps its adapter, and one for which there is no room leaves none", async () => {
  const { system } = await boot()
  const lanes = await system.openLanes()
  const { heard } = lastOf(LANE_WORKER)
  const undo = lanes.adapt(file(1), BUN)!
  heard.length = 0
  undo()
  lanes.adapt(file(1), BUN)
  await settle()
  expect(heard).toEqual([])
  let ino = 2
  while (lanes.adapt(file(ino), BUN)) ino++
  expect(lanes.adapt(file(ino), BASH)).toBeUndefined()
  await settle()
  expect(heard).toEqual([{ adapter: { number: 2, url: BASH.url, connects: false } }, { unused: 2 }])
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
test("a module for lanes from another build is dropped, and the next program asks past the browser's cache", async () => {
  const errors: unknown[] = []
  const address = urlOf(LANES_FILE).href
  const { system } = await boot({
    core: {
      ...sourceOf(buildOf(Core.RUST, coreFile)),
      addressOf: urlOfFile,
      getModule: fetchModule,
    },
    onError: (error) => void errors.push(error),
  })
  const caches = (): unknown[] =>
    fetched().flatMap(([url, how]) =>
      url instanceof URL && url.href === address ? [how?.cache] : [],
    )
  notLinked = "room.start is not there"
  const tries = [system.openLanes(), system.openLanes()]
  const failures = await Promise.all(tries.map((each) => each.catch((error: unknown) => error)))
  // Both waited for the same try.
  expect(caches()).toEqual([undefined])
  expect(failures[0]).toBeInstanceOf(RuntimeFileError)
  expect(failures[0]).toMatchObject({
    url: address,
    reason: RuntimeFileFailure.OTHER_VERSION,
    cause: { message: notLinked },
  })
  expect(failures[1]).toBe(failures[0])
  expect(errors).toEqual([failures[0]])
  notLinked = undefined
  const [one, other] = await Promise.all([system.openLanes(), system.openLanes()])
  expect(other).toBe(one)
  expect(caches()).toEqual([undefined, "reload"])
  expect(those(LANE_WORKER).length).toBe(2)
  expect(errors.length).toBe(1)
})
test("a page with the core in Rust loads what makes their calls with the first program that needs it, and gives it to that Worker", async () => {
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
})
test("when the server doesn't have that file, each program that needs it is told, and other Workers start without a pause", async () => {
  const bytesOf = buildOf(Core.RUST, coreFile)
  const { system, errors } = await boot({
    core: sourceOf(async (file) => {
      if (file === LANES_FILE) throw new Error("the server has it not")
      return bytesOf(file)
    }),
  })
  const page = new WorkerJobs(system.kernel)
  const room = page.room
  expect(room).toBeGreaterThan(0)
  for (let program = 1; program <= 3; program++) {
    await expect(system.openLanes()).rejects.toThrow("the server has it not")
    expect(errors).toEqual(Array<string>(program).fill("Error: the server has it not"))
    expect(page.room).toBe(room)
  }
})
test("a page that ends before that file is compiled doesn't wait for it, and leaves no clock behind", async () => {
  const bytesOf = buildOf(Core.RUST, coreFile)
  const [asked, held] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  const { system, errors } = await boot({
    core: sourceOf(async (file) => {
      if (file !== LANES_FILE) return bytesOf(file)
      asked.resolve()
      await held.promise
      return bytesOf(file)
    }),
  })
  const clocks = new NotedClocks()
  const opening = system.openLanes().catch(String)
  await asked.promise
  await system.stop()
  await settle()
  const { made, left } = clocks
  clocks.end()
  expect(made).toBeGreaterThan(0)
  expect(left).toBe(0)
  expect(await opening).toContain("given up")
  held.resolve()
  expect(errors).toEqual([])
})
/** Gives that Worker a program and kills it, which only this Worker can finish. Answers whether it has to. */
function giveAndKill({ kernel, memory, at }: System): boolean {
  const first = workerOf({ memory, at }, HOME)
  const jobs = new WorkerJobs(first)
  jobs.begin()
  const start = packStart({
    path: "/usr/bin/bun",
    argv: ["bun"],
    env: {},
    cwd: "/",
    uid: 0,
    gid: 0,
    descriptors: [NONE, NONE, NONE],
  })
  const pid = startFor(kernel, createHost(kernel), start)
  expect(pid).toBeGreaterThan(0)
  const slot = jobs.nextJob()
  expect(slot).toBeGreaterThanOrEqual(0)
  jobs.giveJob(slot, LANES, first.takeJob(slot))
  new HostSignals(kernel).kill(pid, Signal.KILL)
  return kernel.dyingIn(LANES) === pid
}
/** After this time, the page looks at what it has to do. */
async function pass({ kernel }: System, clock: PlayedClock, ms: number): Promise<void> {
  const { looks } = clock
  clock.now += ms
  new WorkerJobs(kernel).demandWorker()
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
  lanes.adapt(file(1), BUN)
  const undo = lanes.adapt(file(2), BASH)!
  // The program was started before.
  undo()
  await settle()
  lastOf(LANE_WORKER).say({ refused: { program: "/usr/bin/bash", adapter: 2, why: "Error: no" } })
  lastOf(LANE_WORKER).say({ unneeded: 2 })
  expect(errors).toEqual([
    `Error: /usr/bin/bash can't run, because its adapter bash (${BASH.url}) failed: Error: no`,
  ])
})
test("when the browser can't load the Worker for a program, `onError` hears which file is missing", async () => {
  const { system, errors, reserved } = await boot()
  await system.openLanes()
  const before = reserved()
  const answers = lastOf(LANE_WORKER)
  answers.say({ wanted: 0, init: { lane: makeLane(makeBell()) } })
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
  const { lane } = want(0)
  expect(reserved() - before).toBe(lane.control.byteLength + lane.window.byteLength)
  lastOf(LANE_WORKER).say({ spent: 0 })
  expect(reserved()).toBe(before)
  expect(lastOf(RUNNER).isEnded).toBe(true)
})

test.each(Object.values(Handing))(
  "the Worker that answers hears that programs are handed over by the %s",
  async (laneHanding) => {
    const { system } = await boot({ laneHanding })
    await system.openLanes()
    const [{ lanes }] = lastOf(LANE_WORKER).heard as [{ lanes: LaneSetup }]
    expect(lanes.handing).toBe(laneHanding)
  },
)
test("a port that the Worker that answers has sent goes on to the one for a program", async () => {
  const { system } = await boot()
  await system.openLanes()
  const { port1, port2 } = new MessageChannel()
  want(0, port2)
  const { heard, moved } = lastOf(RUNNER)
  expect([(heard[0] as RunnerSetup).port, moved]).toEqual([port2, [port2]])
  port1.close()
})
test("what a Worker waits for goes to it over the page, and one that has gone gets nothing", async () => {
  const { system } = await boot()
  await system.openLanes()
  want(0)
  const given = { ahead: BASH.url }
  const answers = lastOf(LANE_WORKER)
  answers.say({ waiting: 0, given })
  const { heard } = lastOf(RUNNER)
  expect(heard.slice(1)).toEqual([given])
  answers.say({ spent: 0 })
  answers.say({ waiting: 0, given })
  expect(heard.length).toBe(2)
})

// Ports between the page and its programs

const PROGRAMS = 20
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

  const { kernel } = booted.system
  const host = createHost(kernel)
  // Its children leave no zombies.
  setProcessWord(kernel, host, P.NoChildWait, 1)
  /** A process goes on until somebody ends it. Which Worker has its program is all the same here. */
  const spawn = (parent = host): number => kernel.proc(forkChild(kernel, parent), P.Pid)
  const pid = spawn()
  const slot = kernel.find(pid)

  /** The Worker with this number gets a program. */
  const give = async (runner: number, of = pid): Promise<void> => {
    const parentPid = kernel.proc(kernel.proc(kernel.find(of), P.Parent), P.Pid)
    lastOf(LANE_WORKER).say({ starting: { runner, adapter: 2, pid: of, parentPid } })
    await settle()
  }
  /** There is one, which lives, and gets it. */
  const begin = async (runner: number, of = pid): Promise<SiteWorker> => {
    want(runner)
    const worker = lastOf(RUNNER)
    await worker.live(booted.locks)
    await give(runner, of)
    return worker
  }
  /** Its lane is let go. */
  const spend = async (runner: number): Promise<void> => {
    lastOf(LANE_WORKER).say({ spent: runner })
    await settle()
  }
  return { ...booted, lanes, programs, kernel, host, pid, slot, spawn, give, begin, spend }
}
/** What the Worker heard after its lane. */
const answerTo = (worker: SiteWorker): Connection | undefined =>
  worker.heard[1] as Connection | undefined
/** The program's end. */
function portOf(worker: SiteWorker): MessagePort {
  const answer = answerTo(worker)
  if (!answer || "failed" in answer) throw new Error("there is no port")
  return answer.port
}
/** Whether the page still hears what comes through the port of a program. */
async function hears({ port }: ConnectedProgram, from: MessagePort): Promise<boolean> {
  const heard: unknown[] = []
  port.addEventListener("message", ({ data }) => heard.push(data))
  port.start()
  from.postMessage("hello")
  await settle()
  return heard.length > 0
}

test("a program whose adapter has a `connect` gets a port, and the page the other end of it", async () => {
  const { programs, kernel, host, pid, begin } = await connecting()
  const port = portOf(await begin(0))
  const [{ port: ours, ended, ...names }] = programs as [ConnectedProgram]
  expect([programs.length, ended.aborted]).toEqual([1, false])
  expect(names).toMatchObject({ pid, parentPid: kernel.proc(host, P.Pid) })
  const heard = Promise.withResolvers<unknown>()
  port.onmessage = ({ data }) => port.postMessage([data, "and back"])
  ours.onmessage = ({ data }) => heard.resolve(data)
  ours.postMessage("there")
  expect(await heard.promise).toEqual(["there", "and back"])
  ours.close()
})
/** Timers of a second or more don't run out before `end`, however slow the machine is. Until then they keep what they were given. */
function holdLongTimers(): { end(): void } {
  const { setTimeout } = globalThis
  const held: unknown[] = []
  const started = (use: () => void, ms = 0, ...given: unknown[]): unknown =>
    ms < 1000 ? setTimeout(use, ms, ...given) : held.push(given)
  const spy = spyOn(globalThis, "setTimeout").mockImplementation(started as typeof setTimeout)
  const end = (): void => {
    spy.mockRestore()
    spy.mockClear()
    held.length = 0
  }
  return { end }
}
test("what a sent port leaves behind stays until its Worker is gone, and for a moment more", async () => {
  const { programs, spawn, begin, spend } = await connecting()
  const numbers = Array.from({ length: PROGRAMS }, (_, number) => number)
  const sent: RetentionProbe[] = []
  const dying: (() => Promise<void>)[] = []
  for (const number of numbers) {
    const worker = await begin(number, spawn())
    sent.push(new RetentionProbe(portOf(worker)))
    dying.push(worker.die)
    // The test keeps none of them.
    worker.heard.length = 1
    programs.pop()!.port.close()
  }
  const kept = async (): Promise<number> => {
    await collectGarbage()
    return sent.filter((each) => !each.collected()).length
  }
  expect(await kept()).toBe(PROGRAMS)
  for (const number of numbers) await spend(number)
  // Like a page, which has no Worker any more that it has ended. What listens to one knows its port.
  workers.length = 0
  expect(await kept()).toBe(PROGRAMS)
  const timers = holdLongTimers()
  try {
    for (const die of dying) await die()
    expect(await kept()).toBe(PROGRAMS)
  } finally {
    timers.end()
  }
  expect(await holderAmong(sent)).toBeUndefined()
})
test("each adapter has a `connect` of its own", async () => {
  const { lanes, locks, programs, pid, spawn, begin } = await connecting()
  const others: number[] = []
  lanes.adapt(file(3), { ...BASH, connect: ({ pid }) => void others.push(pid) })
  await begin(0)
  want(1)
  await lastOf(RUNNER).live(locks)
  const other = spawn()
  lastOf(LANE_WORKER).say({ starting: { runner: 1, adapter: 3, pid: other, parentPid: pid } })
  await settle()
  expect([programs.map(({ pid }) => pid), others]).toEqual([[pid], [other]])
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
  const { programs, begin, spend } = await connecting()
  const worker = await begin(0)
  await spend(0)
  expect([worker.isEnded, programs[0]!.ended.aborted]).toEqual([true, false])
  await worker.die()
  expect(programs[0]!.ended.aborted).toBe(true)
})
test("a page ends a program in one step, and hears nothing more from it", async () => {
  const { programs, kernel, slot, begin } = await connecting()
  const worker = await begin(0)
  const port = portOf(worker)
  const [program] = programs as [ConnectedProgram]
  program.port.onmessage = () => expect.unreachable()
  port.postMessage("too late")
  program.kill()
  expect([worker.isEnded, kernel.proc(slot, P.Kill)]).toEqual([true, Signal.KILL])
  program.kill()
  expect(await hears(program, port)).toBe(false)
  expect(program.ended.aborted).toBe(false)
  await worker.die()
  expect(program.ended.aborted).toBe(true)
})
test("the port of a program that has ended by itself stays open until the page closes it or ends the process", async () => {
  const { programs, begin, spend } = await connecting()
  const worker = await begin(0)
  await spend(0)
  await worker.die()
  expect(await hears(programs[0]!, portOf(worker))).toBe(true)
  programs[0]!.kill()
  expect(await hears(programs[0]!, portOf(worker))).toBe(false)
})
test("a page that ends process number 1, which no signal ends, ends the system with it", async () => {
  const { programs, kernel, host, slot, spawn, begin } = await connecting()
  const first = forkChild(kernel, host)
  new ProgramStarts(kernel).beFirst(first)
  const pid = kernel.proc(first, P.Pid)
  const { die } = await begin(0, pid)
  await begin(1, spawn(first))
  const killed = (): number[] => [first, slot].map((slot) => kernel.proc(slot, P.Kill))
  new HostSignals(kernel).kill(pid, Signal.KILL)
  expect([killed(), kernel.words[G.Over]]).toEqual([[0, 0], Over.NO])
  programs[1]!.kill()
  await settle()
  expect([killed(), kernel.words[G.Over]]).toEqual([[0, 0], Over.NO])
  programs[0]!.kill()
  await settle()
  expect([killed(), kernel.words[G.Over]]).toEqual([[Signal.KILL, Signal.KILL], Over.STOPPED])
  await die()
  expect(programs[0]!.ended.aborted).toBe(true)
})
test("a page can end a program before that has its port", async () => {
  const { programs, kernel, slot, begin } = await connecting(({ kill }) => kill())
  const worker = await begin(0)
  expect([worker.isEnded, kernel.proc(slot, P.Kill)]).toEqual([true, Signal.KILL])
  await worker.die()
  expect(programs[0]!.ended.aborted).toBe(true)
})
test("the next program of a process is connected only when the one before it is gone", async () => {
  const order: string[] = []
  const { programs, pid, spawn, begin, spend } = await connecting(({ pid, ended }) => {
    order.push(`starts ${pid}`)
    ended.addEventListener("abort", () => order.push(`ends ${pid}`))
  })
  const { die } = await begin(0)
  await spend(0)
  const next = await begin(1)
  // Nobody else waits for that.
  const other = spawn()
  await begin(2, other)
  expect([programs.length, answerTo(next)]).toEqual([2, undefined])
  await die()
  expect(order).toEqual([`starts ${pid}`, `starts ${other}`, `ends ${pid}`, `starts ${pid}`])
  expect(answerTo(next)).toHaveProperty("port")
})

// What a page holds on to is the process

test("whoever has the first program of a process ends the process with it, also when it runs the next one", async () => {
  const { programs, kernel, slot, begin, spend } = await connecting()
  const first = await begin(0)
  await spend(0)
  await first.die()
  const worker = await begin(1)
  programs[0]!.kill()
  expect([worker.isEnded, kernel.proc(slot, P.Kill)]).toEqual([true, Signal.KILL])
  expect(await hears(programs[1]!, portOf(worker))).toBe(false)
})
test("the next program of a process that the page has ended is never connected", async () => {
  const { programs, begin, spend } = await connecting()
  const { die } = await begin(0)
  await spend(0)
  const next = await begin(1)
  programs[0]!.kill()
  await die()
  expect([programs.length, answerTo(next)]).toEqual([1, undefined])
})
test("a process that goes on with a program without an adapter can still be ended", async () => {
  const { programs, kernel, slot, begin, spend } = await connecting()
  const { die } = await begin(0)
  await spend(0)
  await die()
  expect(kernel.proc(slot, P.Kill)).toBe(0)
  programs[0]!.kill()
  expect(kernel.proc(slot, P.Kill)).toBe(Signal.KILL)
})
test("a page ends a process as soon as it has the kernel's lock, which another Worker can have now", async () => {
  const { system, programs, kernel, slot, begin } = await connecting()
  await begin(0)
  const other = new LockKeeper(system, HOME)
  other.take()
  programs[0]!.kill()
  await settle()
  expect(kernel.proc(slot, P.Kill)).toBe(0)
  other.drop()
  while (kernel.proc(slot, P.Kill) === 0) await Bun.sleep(1)
  expect(kernel.proc(slot, P.Kill)).toBe(Signal.KILL)
})
test("a lane kill waits for the page's own change to finish", async () => {
  const { system, programs, kernel, slot, pid, begin } = await connecting()
  await begin(0)
  const signal = spyOn(system.core!.needed, "signalProcess")
  try {
    expect(kernel.mutex.tryTake()).toBe(true)
    try {
      programs[0]!.kill()
      expect(signal).not.toHaveBeenCalled()
      expect(kernel.proc(slot, P.Kill)).toBe(0)
      expect(kernel.mutex.held()).toBe(true)
    } finally {
      kernel.mutex.drop()
    }
    while (kernel.proc(slot, P.Kill) === 0) await Bun.sleep(1)
    expect(signal.mock.calls).toEqual([[pid, Signal.KILL, slot, true]])
    expect(kernel.proc(slot, P.Kill)).toBe(Signal.KILL)
  } finally {
    signal.mockRestore()
  }
})
test("a later process with the same number is another one, for `kill` and for whoever compares", async () => {
  const { system, programs, kernel, pid, slot, spawn, begin, spend } = await connecting()
  const clock = new PlayedClock()
  try {
    const child = spawn(slot)
    const { die } = await begin(0)
    await begin(1, child)
    await spend(0)
    await die()
    endProcess(kernel, slot, 0)
    expect(kernel.proc(slot, P.State)).toBe(ProcState.Free)
    await pass(system, clock, LOOK_MS)
    kernel.words[G.NextPid] = pid
    expect([spawn(), kernel.find(pid)]).toEqual([pid, slot])
    await begin(2)
    const [first, its, later] = programs as [ConnectedProgram, ConnectedProgram, ConnectedProgram]
    expect(later.pid).toBe(first.pid)
    expect([its.parent === first.process, its.parent === later.process]).toEqual([true, false])
    first.kill()
    await settle()
    expect([kernel.proc(slot, P.Kill), lastOf(RUNNER).isEnded]).toEqual([0, false])
  } finally {
    clock.end()
  }
})
test("a process is the same one through `exec`, and so is the parent of its children", async () => {
  const { programs, host, slot, spawn, begin, spend } = await connecting()
  const { die } = await begin(0)
  await begin(1, spawn(slot))
  await spend(0)
  await die()
  await begin(2)
  await begin(3, spawn(slot))
  await begin(4, spawn(host))
  const [first, child, next, second, other] = programs.map(({ process, parent }) => ({
    process,
    parent,
  }))
  expect(next).toEqual(first!)
  expect([child!.parent, second!.parent]).toEqual([first!.process, first!.process])
  // The page's own process starts both of these.
  expect(other!.parent).toBe(first!.parent)
  expect(new Set([first, child, second, other].map((program) => program!.process)).size).toBe(4)
})

// Pages, Workers and systems that go away

test("a Worker with other Web Locks than the page gets no program, and the page hears that it needs a reload", async () => {
  const { programs, give, errors, reloads } = await connecting()
  const { heard } = lastOf(LANE_WORKER)
  heard.length = 0
  for (const runner of [0, 1]) {
    want(runner)
    await give(runner)
  }
  const others = new PlayedLocks()
  for (const worker of those(RUNNER)) await worker.live(others)
  await settle()
  expect(those(RUNNER).map(({ isEnded }) => isEnded)).toEqual([true, true])
  expect(heard).toEqual([0, 1].map((lost) => ({ lost, hasLived: false })))
  expect(programs).toEqual([])
  expect(reloads).toEqual([expect.stringContaining("needs a reload")])
  expect(errors).toEqual([])
})
test("a page hears once that it needs a reload, although a Worker of the system finds it out as well", async () => {
  const { system, reloads } = await connecting()
  want(0)
  const ofProgram = lastOf(RUNNER)
  isMute = true
  const asking = workerOf(system, HOME)
  const jobs = new WorkerJobs(asking)
  jobs.setSpare(true)
  jobs.demandWorker()
  while (workers.at(-1) === ofProgram) await Bun.sleep(1)
  for (const worker of [ofProgram, workers.at(-1)!]) worker.say({ otherLocks: true })
  await settle()
  expect(workers.slice(-2).map(({ isEnded }) => isEnded)).toEqual([true, true])
  expect(reloads.length).toBe(1)
})
test("a Worker that is ended before it says anything leaves no clock behind", async () => {
  await connecting()
  const clocks = new NotedClocks()
  want(0)
  lastOf(LANE_WORKER).say({ spent: 0 })
  await settle()
  const { made, left } = clocks
  clocks.end()
  expect(made).toBeGreaterThan(0)
  expect(left).toBe(0)
})
test("a Worker starts without a question about the page's lock, so it does while the page is without it", async () => {
  const { programs, locks, give, reloads } = await connecting()
  want(0)
  const worker = lastOf(RUNNER)
  await give(0)
  expect(programs.length).toBe(0)
  const [pageLock] = (worker.heard[0] as RunnerSetup).lockName.split("-lane-")
  const asked: string[] = []
  const { request } = locks
  locks.request = (name, options, use) => {
    asked.push(name)
    return request.call(locks, name, options, use) as ReturnType<typeof use> as never
  }
  await request.call(locks, pageLock!, { steal: true }, () => {})
  await worker.live(locks)
  expect([worker.isEnded, worker.answers, programs.length, reloads]).toEqual([false, [true], 1, []])
  // The page itself takes its lock again.
  expect(asked.filter((name) => name === pageLock).length).toBe(1)
})
test("a Worker that has ended before the page has looked for its lock is not mixed up with the next one of its number", async () => {
  const { reloads } = await connecting()
  want(0)
  const first = lastOf(RUNNER)
  first.say({ here: true })
  lastOf(LANE_WORKER).say({ spent: 0 })
  const { heard } = lastOf(LANE_WORKER)
  heard.length = 0
  want(0)
  await settle()
  expect([first.answers, lastOf(RUNNER).answers, reloads]).toEqual([[], [], []])
  expect([lastOf(RUNNER).isEnded, heard]).toEqual([false, []])
})
test("a program that ends its own Worker is over, and `ended` says so", async () => {
  const { programs, begin } = await connecting()
  const { heard } = lastOf(LANE_WORKER)
  heard.length = 0
  const { die } = await begin(0)
  await die()
  expect(heard).toEqual([{ lost: 0, hasLived: true }])
  expect(programs[0]!.ended.aborted).toBe(true)
})
test("whoever sleeps until it has the turn wakes when the page ends or loses its Worker, however that happens", async () => {
  const { system, programs, spawn, begin, spend } = await connecting()
  /** The program of the newest Worker has asked something, and sleeps until it has the turn. */
  const asks = (): Int32Array => {
    const { lane } = lastOf(RUNNER).heard[0] as RunnerSetup
    const words = new Int32Array(lane.control)
    words[L.Turn] = Turn.Kernel
    expect(Atomics.waitAsync(words, L.Turn, Turn.Kernel).async).toBe(true)
    return words
  }
  const { die } = await begin(0, spawn())
  const lost = asks()
  await die()
  await begin(1, spawn())
  const spent = asks()
  await spend(1)
  await begin(2, spawn())
  const killed = asks()
  programs.at(-1)!.kill()
  want(3)
  const failed = asks()
  lastOf(RUNNER).onerror!({ message: "it can't be loaded" })
  await begin(4, spawn())
  const left = asks()
  await system.stop()
  const seen = Object.entries({ lost, spent, killed, failed, left }).map(([what, words]) => [
    what,
    words[L.Turn],
    words[L.Reply],
    // So many still sleep.
    Atomics.notify(words, L.Turn),
  ])
  const taken = [Turn.Program, Reply.Gone, 0]
  expect(seen).toEqual([
    ["lost", ...taken],
    ["spent", ...taken],
    ["killed", ...taken],
    ["failed", ...taken],
    ["left", ...taken],
  ])
})
test("a program that is over before its turn is never connected, and neither is one in its place", async () => {
  const { system, locks, programs, begin, spend } = await connecting()
  const { die } = await begin(0)
  await spend(0)
  const waits = await begin(1)
  await system.kill(LANES)
  await system.start(LANES)
  want(1)
  // It could take a program at once, but this one isn't for it.
  await lastOf(RUNNER).live(locks)
  await die()
  expect([programs.length, answerTo(waits), answerTo(lastOf(RUNNER))]).toEqual([
    1,
    undefined,
    undefined,
  ])
})
test("a `connect` that throws leaves the program without a port, and with the reason", async () => {
  const closed: number[] = []
  const { programs, pid, begin, spend } = await connecting(({ pid, port }) => {
    spyOn(port, "close").mockImplementation(() => void closed.push(pid))
    throw new TypeError("not this one")
  })
  const worker = await begin(0)
  expect(answerTo(worker)).toEqual({ failed: "TypeError: not this one" })
  // Nobody else has it, and Firefox would keep it.
  expect(closed).toEqual([pid])
  await spend(0)
  await worker.die()
  expect(programs[0]!.ended.aborted).toBe(true)
})
test("the end of the system is the end of its programs, also of one that still waits for its port", async () => {
  const { system, programs, spawn, begin } = await connecting()
  const first = await begin(0)
  lastOf(LANE_WORKER).say({ spent: 0 })
  const waits = await begin(1)
  const other = await begin(2, spawn())
  await system.stop()
  for (const { die } of [first, other]) await die()
  expect([first, waits, other].map(({ isEnded }) => isEnded)).toEqual([true, true, true])
  expect(answerTo(waits)).toBeUndefined()
  expect(programs.map(({ ended }) => ended.aborted)).toEqual([true, true])
})
