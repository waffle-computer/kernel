/** When the parent of a stopped program hears of it: once none of its threads runs, so nothing comes from it afterwards. */
import { Core } from "../core/builds.ts"
import { childNews, condemn, signalFrom } from "./children.ts"
import { createHost, endProcess, forkProcess } from "../processes.ts"
import { giveMemory } from "../given-memory.ts"
import { afterAll, expect, test } from "bun:test"
import { bootReleased, bootWith } from "../check.ts"
import {
  CONTINUED,
  Job,
  P,
  Signal,
  THREAD_OVER,
  Task,
  WaitEvent,
  signaled,
  stoppedBy,
} from "../core.ts"
import { testReleased } from "../program-tests.ts"
import { chooseForFile, besideHost, sceneOf } from "../scene.ts"
import { sh } from "./driver.ts"
import { Spread } from "../../../kernel/worker/options.ts"
import { I32, Op } from "../../../kernel/worker/wasm-code.ts"
import { SECOND, scene, send, type Thread } from "./exec-scene.ts"
import { build, call, constant, DROP } from "./module.ts"

const selected = await chooseForFile(afterAll)

const PROGRAM = 3
const SOME_PAGES = 10
/** A few can come from other wake-ups. */
const MOST_LOOKS = 5
const ANY_NEWS = WaitEvent.Ended | WaitEvent.Stopped | WaitEvent.Continued
const STOPPED = stoppedBy(Signal.STOP)

/** One thread plays all Workers, so everything has one order. No thread runs yet. */
function stopScene() {
  const all = scene()
  const { page, starter, parent, slot, first, second, third } = all
  const collect = childNews(starter, parent, ANY_NEWS)
  const news = (): number => collect()[1]
  const signal = (number: number): void => {
    expect(send(all, number)).toBe(0)
  }
  const runs = (thread: Thread): void => thread.kernel.setRunning(thread.slot, true)
  const pauses = (thread: Thread): void => {
    thread.kernel.setRunning(thread.slot, false)
    thread.kernel.stoodStill(slot)
  }
  return { page, first, second, third, news, signal, runs, pauses }
}

test.skipIf(selected === Core.TYPESCRIPT)(
  "an unfinished host operation cannot fall through to another core",
  () => {
    const { page, self, pid } = scene()
    const { core } = page
    if (!core) throw new Error("missing Rust host")
    core.kill = () => undefined
    core.wait = () => undefined
    core.condemn = () => undefined
    expect(() => signalFrom(page, self, pid, Signal.STOP)).toThrow("Rust could not signal a child")
    expect(childNews(page, self)).toThrow("Rust could not wait for a child")
    expect(() => condemn(page, SECOND)).toThrow("Rust could not stop a Worker")
  },
)

test("a program of which no thread runs has stopped at once", () => {
  const { news, signal } = stopScene()
  signal(Signal.STOP)
  expect([news(), news()]).toEqual([STOPPED, 0])
})
test("the last thread that runs says that the program has stopped", () => {
  const { first, second, news, signal, runs, pauses } = stopScene()
  runs(first)
  runs(second)
  signal(Signal.STOP)
  expect(news()).toBe(0)
  pauses(first)
  expect(news()).toBe(0)
  pauses(second)
  expect([news(), news()]).toEqual([STOPPED, 0])
})
test("a thread that ends is no longer waited for", () => {
  const { second, news, signal, runs } = stopScene()
  runs(second)
  signal(Signal.STOP)
  expect(news()).toBe(0)
  endProcess(second.kernel, second.slot, THREAD_OVER)
  expect(news()).toBe(STOPPED)
})
test("a program that goes on before all of it has stopped has only gone on", () => {
  const { first, news, signal, runs, pauses } = stopScene()
  runs(first)
  signal(Signal.STOP)
  signal(Signal.CONT)
  pauses(first)
  expect([news(), news()]).toEqual([CONTINUED, 0])
})
test("a program that loses the Worker of a running thread has ended, and not stopped", () => {
  const { page, first, second, third, news, signal, runs } = stopScene()
  runs(second)
  signal(Signal.STOP)
  condemn(page, SECOND)
  expect(news()).toBe(0)
  for (const { kernel, slot } of [first, third]) endProcess(kernel, slot, signaled(Signal.KILL))
  expect(news()).toBe(signaled(Signal.KILL))
})

/** What a Worker does with a program that waits, without any program. */
interface Inside {
  resumed(): void
  mayRun(p: Task): boolean
  pause(p: Task): Promise<void>
  holdOthers(p: Task): Generator<undefined, void>
}
async function bareHost() {
  const host = await bootWith([], () => "")
  const { kernel } = host
  const parent = createHost(kernel, 0)
  const slot = forkProcess(kernel, parent)
  expect(slot).toBeGreaterThanOrEqual(0)
  const p = new Task(slot, kernel.proc(slot, P.Pid))
  const collect = childNews(kernel, parent, ANY_NEWS)
  const news = (): number => collect()[1]
  const inside = host as unknown as Inside
  inside.resumed()
  const signal = (number: number): void => {
    expect(signalFrom(kernel, parent, p.pid, number)).toBe(0)
  }
  return { host, kernel, p, news, signal, inside }
}
test("a program that is stopped before it begins, or gets its turn back, doesn't run", async () => {
  const { kernel, p, news, signal, inside } = await bareHost()
  // Its Worker has just taken it up.
  kernel.setRunning(p.slot, true)
  signal(Signal.STOP)
  expect(news()).toBe(0)
  expect(inside.mayRun(p)).toBe(false)
  expect([news(), news()]).toEqual([STOPPED, 0])
  signal(Signal.CONT)
  expect(inside.mayRun(p)).toBe(true)
})
test("a program that waits only for its turn has not stopped yet", async () => {
  const { p, news, signal, inside } = await bareHost()
  expect(inside.mayRun(p)).toBe(true)
  p.yielding = true
  const turn = inside.pause(p)
  signal(Signal.STOP)
  expect(news()).toBe(0)
  await turn
  expect(news()).toBe(0)
  // At its next check it waits for SIGCONT.
  void inside.pause(p)
  expect([news(), news()]).toEqual([STOPPED, 0])
})
test("a thread that forks sleeps until the others stand still", async () => {
  const { host, kernel, p, inside } = await bareHost()
  giveMemory(kernel, p.slot, SOME_PAGES)
  // The second thread runs in another Worker.
  const other = (await besideHost(host, 1)).kernel
  other.begin()
  other.addModule(PROGRAM, Job.Thread)
  other.learnMemory(kernel.memoryOf(p.slot))
  expect(kernel.spawnThread(p.slot, PROGRAM, 0)).toBeGreaterThan(0)
  const thread = other.nextJob()
  expect(thread).toBeGreaterThanOrEqual(0)
  other.finishJob(thread)
  other.setRunning(thread, true)
  p.threaded = true
  expect(inside.mayRun(p)).toBe(true)
  const holding = inside.holdOthers(p)
  let looks = 0
  const isHeld = (async () => {
    while (!holding.next().done) {
      if (++looks > MOST_LOOKS) throw new Error("it wakes itself")
      await inside.pause(p)
    }
  })()
  await Promise.race([isHeld, Bun.sleep(1)])
  expect(looks).toBeGreaterThan(0)
  other.setRunning(thread, false)
  other.stoodStill(thread)
  await isHeld
  expect(kernel.areHeld(p.slot)).toBe(true)
})

const four = [I32, I32, I32, I32]
const imports = [
  { module: "runtime_proc", name: "clock_nanosleep", params: four, results: [I32] },
  { module: "wasi_snapshot_preview1", name: "fd_write", params: four, results: [I32] },
  { module: "runtime_proc", name: "kill", params: [I32, I32], results: [I32] },
  { module: "runtime_proc", name: "waitid", params: four, results: [I32] },
  { module: "runtime_proc", name: "getpid", params: [], results: [I32] },
] as const
enum Call {
  Sleep,
  Write,
  Kill,
  WaitId,
  GetPid,
}
const EMPTY = 0x40
const MONOTONIC = 1
const STDOUT = 1
const WSTOPPED = 2
const NS_PER_MS = 1_000_000
/** Where the two programs keep how long they sleep and what they say. */
enum At {
  Sleep = 0,
  LongSleep = 16,
  Vector = 64,
  Text = 80,
  Written = 100,
  Info = 200,
}
const time = (ms: number): Uint8Array =>
  new Uint8Array(new Uint32Array([0, 0, ms * NS_PER_MS, 0]).buffer)
const says = (letter: string) => [
  { at: At.Vector, bytes: new Uint8Array(new Uint32Array([At.Text, 1]).buffer) },
  { at: At.Text, bytes: new TextEncoder().encode(letter) },
]
const calls = (func: Call, ...given: number[]): number[] =>
  given.flatMap(constant).concat(call(func), DROP)
const sleeps = (at: At): number[] => calls(Call.Sleep, MONOTONIC, 0, at, 0)
const SAY = calls(Call.Write, STDOUT, At.Vector, 1, At.Written)
/** To the process whose number is so much higher. */
const sends = (after: number, signal: Signal): number[] =>
  [call(Call.GetPid), constant(after), Op.I32_ADD, constant(signal), call(Call.Kill), DROP].flat()

/** Says v and sleeps for a moment, without end. */
const writer = build({
  imports,
  functions: [
    { code: [Op.LOOP, EMPTY].concat(SAY, sleeps(At.Sleep), Op.BR, 0, Op.END), export: "_start" },
  ],
  data: [{ at: At.Sleep, bytes: time(0.3) }].concat(says("v")),
})
/** Its children are a job that computes and a writer. It stops the writer, waits until that is so, and says |. */
const stopper = build({
  imports,
  functions: [
    {
      code: [
        sleeps(At.Sleep),
        sends(2, Signal.STOP),
        calls(Call.WaitId, 0, 0, WSTOPPED, At.Info),
        SAY,
        sleeps(At.LongSleep),
        sends(2, Signal.KILL),
        sends(1, Signal.KILL),
      ].flat(),
      export: "_start",
    },
  ],
  data: [
    { at: At.Sleep, bytes: time(12.3) },
    { at: At.LongSleep, bytes: time(30.3) },
  ].concat(says("|")),
})
const ROUNDS = 40
const HANG_MS = 60_000

testReleased(
  "a program writes nothing once its parent has heard that it is stopped",
  async () => {
    const host = await bootReleased({ spread: Spread.NONE })
    const { root } = await sceneOf(host)
    root.put("/usr/bin/writer", writer, 0o755)
    root.put("/usr/bin/stopper", stopper, 0o755)
    for (let round = 0; round < ROUNDS; round++) {
      const { out } = await sh(host, "(while :; do :; done) & writer & exec stopper")
      expect(out).toMatch(/^v+\|$/)
    }
  },
  HANG_MS,
)
