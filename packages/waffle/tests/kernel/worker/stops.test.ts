/** When the parent of a stopped program hears of it: once none of its threads runs, so nothing comes from it afterwards. */
import { expect, test } from "bun:test"
import { bootReleased, bootWith } from "../check.ts"
import {
  CONTINUED,
  Job,
  type JobRequest,
  Kernel,
  P,
  PAGE_OWNER,
  SharedStore,
  Signal,
  Task,
  WaitEvent,
  WaitFor,
  kernelLayout,
  newMemory,
  signaled,
  stoppedBy,
} from "../core.ts"
import { testReleased } from "../program-tests.ts"
import { sh } from "../../../kernel/worker/driver.ts"
import { Spread } from "../../../kernel/worker/options.ts"
import { I32, Op } from "../../../kernel/worker/wasm-code.ts"
import { build, call, constant, DROP } from "./module.ts"

const PROGRAM = 3
const SOME_PAGES = 10
/** A few can come from other wake-ups. */
const MOST_LOOKS = 5
const ANY_NEWS = WaitEvent.Ended | WaitEvent.Stopped | WaitEvent.Continued
const STOPPED = stoppedBy(Signal.STOP)

/** A process with two threads, each in a Worker of its own. One thread plays all Workers, so everything has one order. */
function scene() {
  const at = kernelLayout({ pages: 256, processes: 64 })
  const memory = newMemory(at)
  SharedStore.format(memory, at, false)
  const page = new Kernel(memory, at, PAGE_OWNER)
  page.mutex.mayPark = false
  const begin = (worker: number, kind: Job): Kernel => {
    const kernel = new Kernel(memory, at, worker)
    kernel.begin()
    kernel.addModule(PROGRAM, kind)
    return kernel
  }
  const starter = begin(1, Job.Exec)
  const parent = starter.createHost(1)
  const slot = starter.fork(parent)
  const first = begin(2, Job.Exec)
  starter.giveJob(slot, 2, {
    kind: Job.Exec,
    module: PROGRAM,
    block: 0,
    value: 0,
    bytes: 0,
    arena: 0,
    from: 0,
  } satisfies JobRequest)
  expect(first.nextJob()).toBe(slot)
  first.finishJob(slot)
  const shared = first.addMemory(slot, SOME_PAGES)
  const second = begin(3, Job.Thread)
  second.learnMemory(shared)
  expect(first.spawnThread(slot, PROGRAM, 0)).toBeGreaterThan(0)
  const thread = second.nextJob()
  second.finishJob(thread)
  const out = new Int32Array(2)
  const news = (): number => {
    starter.wait(parent, WaitFor.Any, 0, false, out, false, ANY_NEWS)
    return out[1]!
  }
  const signal = (number: number): void => {
    expect(starter.kill(page.proc(slot, P.Pid), number)).toBe(0)
  }
  const pauses = (kernel: Kernel, at: number): void => {
    kernel.setRunning(at, false)
    kernel.stoodStill(slot)
  }
  return { page, first, second, slot, thread, news, signal, pauses }
}

test("a program of which no thread runs has stopped at once", () => {
  const { news, signal } = scene()
  signal(Signal.STOP)
  expect([news(), news()]).toEqual([STOPPED, 0])
})
test("the last thread that runs says that the program has stopped", () => {
  const { first, second, slot, thread, news, signal, pauses } = scene()
  first.setRunning(slot, true)
  second.setRunning(thread, true)
  signal(Signal.STOP)
  expect(news()).toBe(0)
  pauses(first, slot)
  expect(news()).toBe(0)
  pauses(second, thread)
  expect([news(), news()]).toEqual([STOPPED, 0])
})
test("a thread that ends is no longer waited for", () => {
  const { second, thread, news, signal } = scene()
  second.setRunning(thread, true)
  signal(Signal.STOP)
  expect(news()).toBe(0)
  second.end(thread, -1)
  expect(news()).toBe(STOPPED)
})
test("a program that goes on before all of it has stopped has only gone on", () => {
  const { first, slot, news, signal, pauses } = scene()
  first.setRunning(slot, true)
  signal(Signal.STOP)
  signal(Signal.CONT)
  pauses(first, slot)
  expect([news(), news()]).toEqual([CONTINUED, 0])
})
test("a program that loses the Worker of a running thread has ended, and not stopped", () => {
  const { page, first, second, slot, thread, news, signal } = scene()
  second.setRunning(thread, true)
  signal(Signal.STOP)
  page.condemn(3)
  expect(news()).toBe(0)
  first.end(slot, signaled(Signal.KILL))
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
  const parent = kernel.createHost(0)
  const slot = kernel.fork(parent)
  const p = new Task(slot, kernel.proc(slot, P.Pid))
  const out = new Int32Array(2)
  const news = (): number => {
    kernel.wait(parent, WaitFor.Any, 0, false, out, false, ANY_NEWS)
    return out[1]!
  }
  const inside = host as unknown as Inside
  inside.resumed()
  return { kernel, p, news, inside }
}
test("a program that is stopped before it begins, or gets its turn back, doesn't run", async () => {
  const { kernel, p, news, inside } = await bareHost()
  // Its Worker has just taken it up.
  kernel.setRunning(p.slot, true)
  kernel.kill(p.pid, Signal.STOP)
  expect(news()).toBe(0)
  expect(inside.mayRun(p)).toBe(false)
  expect([news(), news()]).toEqual([STOPPED, 0])
  kernel.kill(p.pid, Signal.CONT)
  expect(inside.mayRun(p)).toBe(true)
})
test("a program that waits only for its turn has not stopped yet", async () => {
  const { kernel, p, news, inside } = await bareHost()
  expect(inside.mayRun(p)).toBe(true)
  p.yielding = true
  const turn = inside.pause(p)
  kernel.kill(p.pid, Signal.STOP)
  expect(news()).toBe(0)
  await turn
  expect(news()).toBe(0)
  // At its next check it waits for SIGCONT.
  void inside.pause(p)
  expect([news(), news()]).toEqual([STOPPED, 0])
})
test("a thread that forks sleeps until the others stand still", async () => {
  const { kernel, p, inside } = await bareHost()
  kernel.addMemory(p.slot, SOME_PAGES)
  // The second thread runs in another Worker.
  const other = new Kernel(kernel.memory, kernel.at, 1)
  other.begin()
  other.addModule(PROGRAM, Job.Thread)
  other.learnMemory(kernel.memoryOf(p.slot))
  expect(kernel.spawnThread(p.slot, PROGRAM, 0)).toBeGreaterThan(0)
  const thread = other.nextJob()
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
  other.tellHolder(thread)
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
    await host.files.put("/usr/bin/writer", writer, 0o755)
    await host.files.put("/usr/bin/stopper", stopper, 0o755)
    for (let round = 0; round < ROUNDS; round++) {
      const { out } = await sh(host, "(while :; do :; done) & writer & exec stopper")
      expect(out).toMatch(/^v+\|$/)
    }
  },
  HANG_MS,
)
