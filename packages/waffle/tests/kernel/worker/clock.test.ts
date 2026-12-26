/** The time that a program has run, which `times` and `getrusage` tell. One thread plays all Workers. */
import { afterAll, expect, spyOn, test } from "bun:test"
import { bootReleased } from "../check.ts"
import { computedMs } from "../computed.ts"
import { bytesOf, EXIT, SPAWN, text, times, WAITID } from "../foreign/code.ts"
import { testReleased } from "../program-tests.ts"
import { chooseForFile, sceneOf } from "../scene.ts"
import { WaitOption } from "../../../kernel/abi/wire.ts"
import { sh } from "../../../kernel/worker/driver.ts"
import { Spread } from "../../../kernel/worker/options.ts"
import { I32 } from "../../../kernel/worker/wasm-code.ts"
import { build, call, constant, DROP } from "./module.ts"
import { makeWorld, newWorker, OTHER } from "../world.ts"
import { Host } from "../../../kernel/worker/host.ts"
import { Job, P, ProcState, type Task } from "../core.ts"
import { SuspendHost } from "../../../kernel/worker/suspend-host.ts"

await chooseForFile(afterAll)

const MODULE = 0
/** The table has units of 0.01 ms. */
const UNITS_PER_MS = 100
const RAN_MS = 1000
const UNITS_PER_HOUR = 3_600_000 * UNITS_PER_MS
const HOURS = 60 * 24

function scene() {
  const here = makeWorld()
  const { kernel, files, calls, at, tasks, seat } = here
  const there = newWorker(kernel.words.buffer as SharedArrayBuffer, at, OTHER, tasks)
  for (const each of [kernel, there.kernel]) {
    each.addModule(MODULE, Job.Exec)
    each.begin()
  }
  const program = tasks[0]!
  seat.proc = program
  program.since = performance.now() - RAN_MS
  const image = { place: { seat }, lenders: [], spoiled: false }
  const parts = {
    kernel,
    files,
    calls,
    tasks: new Map(),
    counters: { sent: 0 },
    options: {},
    mayQueue: () => true,
    missed: () => {},
    room: { drop: () => {} },
    instances: { give: () => {} },
  }
  const counted = (): number => kernel.proc(program.slot, P.Cpu)
  return { here, there, program, image, parts, counted }
}

test("a program that another Worker starts: the time so far is there before that one looks, and afterwards only it counts", () => {
  const { here, there, program, image, parts, counted } = scene()
  const host = Object.assign(Object.create(Host.prototype) as object, parts) as unknown as {
    send(p: Task, to: { readonly id: number }): boolean
    vacate(from: typeof image): unknown
  }
  expect(host.send(program, { id: MODULE })).toBe(true)
  expect(counted()).toBeGreaterThanOrEqual(RAN_MS * UNITS_PER_MS)
  expect([there.kernel, here.kernel].map((kernel) => kernel.nextJob())).toContain(program.slot)
  there.kernel.setTime(program.slot, 1)
  host.vacate(image)
  expect(counted()).toBe(1)
})

test("a program that forks keeps the time before the fork", () => {
  const { image, parts, counted } = scene()
  const host = Object.assign(Object.create(SuspendHost.prototype) as object, parts, {
    captured: () => true,
    lacksCopies: () => false,
    stopsComputing: () => {},
    lend: () => {},
    stoppedAt: -Infinity,
  }) as unknown as {
    left(from: typeof image, error: unknown): unknown
  }
  expect(host.left(image, undefined)).toBe(image)
  expect(counted()).toBeGreaterThanOrEqual(RAN_MS * UNITS_PER_MS)
})

test("a time of days is told right, and also while its thread goes on counting", () => {
  const { kernel, tasks } = makeWorld()
  const { slot } = tasks[0]!
  const told: number[] = []
  const wanted: number[] = []
  const tell = (hours: number): void => {
    told.push(kernel.timeOf(slot, true) / UNITS_PER_HOUR)
    wanted.push(hours)
  }
  for (let hours = 0; hours <= HOURS; hours++) {
    kernel.setTime(slot, hours * UNITS_PER_HOUR)
    tell(hours)
    // Who reads can have the word of one moment and the byte beside it of another.
    for (const other of [Math.max(hours - 2, 0), hours + 2]) {
      kernel.setProc(slot, P.Cpu, other * UNITS_PER_HOUR)
      tell(other)
    }
  }
  expect(told).toEqual(wanted)
})

test("the machine's idle time never goes back, whichever Worker tells it", () => {
  const { kernel, at, tasks } = makeWorld()
  const there = newWorker(kernel.words.buffer as SharedArrayBuffer, at, OTHER, tasks).kernel
  expect(kernel.idleTime(500)).toBe(500)
  expect(there.idleTime(480)).toBe(500)
  expect(there.idleTime(510)).toBe(510)
  expect(kernel.idleTime(500)).toBe(510)
})

const ends = build({
  imports: [EXIT],
  functions: [{ code: constant(0).concat(call(0)), export: "_start" }],
})
/** Where the program below has the record that names `ends`, and where it is told how that ended. */
const [RECORD, STRINGS, NAME, INFO] = [0, 48, 64, 128]
const RECORD_BYTES = 36
/** It computes for some milliseconds in each round, then starts a program with `posix_spawn` and waits for it. */
const [ROUNDS, LOOPS] = [40, 3_000_000]
const starts = build({
  imports: [EXIT, SPAWN, WAITID],
  functions: [
    {
      locals: [I32, I32],
      code: times(
        ROUNDS,
        0,
        times(LOOPS, 1, []).concat(
          [RECORD, RECORD_BYTES].flatMap(constant),
          call(1),
          DROP,
          [0, 0, WaitOption.EXITED, INFO].flatMap(constant),
          call(2),
          DROP,
        ),
      ).concat(constant(0), call(0)),
      export: "_start",
    },
  ],
  data: [
    { at: RECORD, bytes: bytesOf(NAME, STRINGS, STRINGS + 8) },
    { at: STRINGS, bytes: bytesOf(NAME) },
    { at: NAME, bytes: text("/work/ends\0") },
  ],
})
testReleased("a program that starts others has all the time that it has computed", async () => {
  const clock = spyOn(performance, "now").mockImplementation(computedMs)
  /** The time that has passed, and the time of all programs, before and after it. */
  const seen: { at: number; ran: number }[] = []
  try {
    // Its time is counted only where it stops, and here that is never because a slice is over.
    const host = await bootReleased({ spread: Spread.NONE, sliceMs: Infinity })
    const { kernel } = host
    const { root } = await sceneOf(host)
    root.mkdir("/work")
    root.put("/work/ends", ends, 0o755)
    root.put("/work/starts", starts, 0o755)
    const stdout = (): void => {
      let ran = 0
      for (let slot = 0; slot < kernel.at.processes; slot++)
        if (kernel.proc(slot, P.State) === ProcState.Running)
          ran += kernel.proc(slot, P.Cpu) + kernel.proc(slot, P.CpuChildren)
      seen.push({ at: performance.now(), ran: ran / UNITS_PER_MS })
    }
    await sh(host, "echo; /work/starts; echo", { stdout, atOnce: true })
  } finally {
    clock.mockRestore()
  }
  const [before, after] = seen as [(typeof seen)[0], (typeof seen)[0]]
  const passed = after.at - before.at
  expect(after.ran - before.ran).toBeGreaterThan(passed * 0.6)
  expect(after.ran - before.ran).toBeLessThan(passed * 1.05)
})
