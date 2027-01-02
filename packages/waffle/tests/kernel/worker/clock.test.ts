/** The time that a program has run, which `times` and `getrusage` tell. One thread plays all Workers. */
import { setProcessWord } from "../processes.ts"
import { afterAll, expect, spyOn, test } from "bun:test"
import { bootReleased } from "../check.ts"
import { bytesOf, EXIT, SPAWN, text, times, WAITID, WRITE } from "../foreign/code.ts"
import { testReleased } from "../program-tests.ts"
import { mountProc } from "../core/outside.ts"
import { chooseForFile, sceneOf } from "../scene.ts"
import { WaitOption } from "../../../kernel/abi/wire.ts"
import { sh } from "./driver.ts"
import { Spread } from "../../../kernel/worker/options.ts"
import { I32 } from "../../../kernel/worker/wasm-code.ts"
import { build, call, constant, DROP } from "./module.ts"
import { AT_CWD, makeWorld, newWorker, OTHER, type World } from "../world.ts"
import { Host } from "../../../kernel/worker/host.ts"
import { Access, Job, P, ProcState } from "../../../kernel/tables/layout.ts"
import { beganIn } from "../../../kernel/tables/memory.ts"
import { sharedNow } from "../../../store/clock.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import type { Image } from "../../../kernel/worker/program.ts"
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
  for (const each of [here, there]) {
    each.jobs.addModule(MODULE, Job.Exec)
    each.jobs.begin()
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
    room: { leave: () => {} },
    slots: { keepBack: () => undefined },
    instances: { give: () => {} },
    mappings: { departs: () => undefined },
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
  expect([there, here].map((each) => each.jobs.nextJob())).toContain(program.slot)
  there.kernel.ran(program.slot, 1)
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
    told.push(kernel.timeOf(slot) / UNITS_PER_HOUR)
    wanted.push(hours)
  }
  for (let hours = 0; hours <= HOURS; hours++) {
    kernel.ran(slot, hours * UNITS_PER_HOUR)
    tell(hours)
    // Who reads can have the word of one moment and the byte beside it of another.
    for (const other of [Math.max(hours - 2, 0), hours + 2]) {
      setProcessWord(kernel, slot, P.Cpu, other * UNITS_PER_HOUR)
      tell(other)
    }
  }
  expect(told).toEqual(wanted)
})

const MS_PER_TICK = 10
const UP_MS = 60_000
const PROC_BYTES = 100
const BUSY_MS = 10_000_000
/** What a program of this Worker reads. The file says it in seconds with two digits, which are ticks. */
function idleTicks({ by, tasks: [task] }: World): number {
  const fd = by.open(task!, AT_CWD, "/proc/uptime", true, 0, Access.Read, 0, 0)
  expect(fd).toBeGreaterThanOrEqual(0)
  const bytes = new Uint8Array(PROC_BYTES)
  const count = by.read(task!, fd, bytes)
  expect(count).toBeGreaterThan(0)
  expect(by.close(task!, fd)).toBe(0)
  const [, idle] = new TextDecoder().decode(bytes.subarray(0, count)).trimEnd().split(" ")
  expect(idle).toMatch(/^\d+\.\d\d$/)
  return Number(idle!.replace(".", ""))
}
test("the machine's idle time never goes back, whichever Worker tells it", () => {
  const { kernel, at, tasks, root } = makeWorld()
  mountProc(root)
  const { slot } = tasks[0]!
  // A Worker may look only at its own start when the system began.
  const startAfter = (upMs: number, worker: number): World => {
    beganIn(kernel.memory)[0] = sharedNow() - upMs
    return newWorker(kernel.memory, at, worker, tasks)
  }
  const here = startAfter(UP_MS, OTHER)
  const there = startAfter(UP_MS, OTHER + 1)
  const first = idleTicks(here)
  expect(first).toBeGreaterThanOrEqual(UP_MS / MS_PER_TICK)
  // With more Workers than processors, programs can run for longer than there was time.
  there.kernel.ran(slot, 0, BUSY_MS)
  expect(idleTicks(there)).toBe(first)
  const last = startAfter(BUSY_MS + 2 * UP_MS, OTHER + 2)
  const later = idleTicks(last)
  expect(later).toBeGreaterThan(first)
  kernel.ran(slot, 0, 2 * BUSY_MS)
  expect(idleTicks(last)).toBe(later)
  expect(idleTicks(here)).toBe(later)
})

/** Where the programs below have what they write, and where they are told how much that was. */
const [PIECE, WRITTEN, TICK] = [256, 264, 272]
const PIECE_BYTES = 8
/** A program that writes this has computed for `TICK_MS`: the test puts its clock forward within the write. */
const TICK_TEXT = "."
const TICK_MS = 10
const compute = (write: number): number[] =>
  [1, PIECE, 1, WRITTEN].flatMap(constant).concat(call(write), DROP)
const tick = [
  { at: PIECE, bytes: bytesOf(TICK, 1) },
  { at: TICK, bytes: text(TICK_TEXT) },
]
const ends = (computes: boolean) =>
  build({
    imports: [EXIT, WRITE],
    functions: [
      { code: (computes ? compute(1) : []).concat(constant(0), call(0)), export: "_start" },
    ],
    data: tick,
  })
/** Where the program below has the record that names `ends`, and where it is told how that ended. */
const [RECORD, STRINGS, NAME, INFO] = [0, 48, 64, 128]
const RECORD_BYTES = 36
const ROUNDS = 40
/** It computes in each round, then starts a program with `posix_spawn` and waits for it. */
const starts = build({
  imports: [EXIT, SPAWN, WAITID, WRITE],
  functions: [
    {
      code: times(
        ROUNDS,
        0,
        compute(3).concat(
          [RECORD, RECORD_BYTES].flatMap(constant),
          call(1),
          DROP,
          [0, 0, WaitOption.EXITED, INFO].flatMap(constant),
          call(2),
          DROP,
        ),
      ).concat(constant(0), call(0)),
      locals: [I32],
      export: "_start",
    },
  ],
  data: tick.concat(
    { at: RECORD, bytes: bytesOf(NAME, STRINGS, STRINGS + PIECE_BYTES) },
    { at: STRINGS, bytes: bytesOf(NAME) },
    { at: NAME, bytes: text("/work/ends\0") },
  ),
})
async function counted(computes: boolean): Promise<number[]> {
  // Its time is counted only where it stops, and here that is never because a slice is over.
  const host = await bootReleased({ spread: Spread.NONE, sliceMs: Infinity })
  const { kernel } = host
  const { root } = await sceneOf(host)
  root.mkdir("/work")
  root.put("/work/ends", ends(computes), 0o755)
  root.put("/work/starts", starts, 0o755)
  let now = Math.ceil(performance.now())
  const clock = spyOn(performance, "now").mockImplementation(() => now)
  /** What all programs have run, in ms, whenever the shell says a line. */
  const seen: number[] = []
  const stdout = (bytes: Uint8Array): void => {
    if (new TextDecoder().decode(bytes) === TICK_TEXT) {
      now += TICK_MS
      return
    }
    let ran = 0
    for (let slot = 0; slot < kernel.at.processes; slot++)
      if (kernel.proc(slot, P.State) === ProcState.Running)
        ran += kernel.proc(slot, P.Cpu) + kernel.proc(slot, P.CpuChildren)
    seen.push(ran / UNITS_PER_MS)
  }
  try {
    await sh(host, "echo; /work/starts; echo", { stdout, atOnce: true })
  } finally {
    clock.mockRestore()
  }
  return seen
}
testReleased("a program that starts others has all the time that it has computed", async () => {
  expect(await counted(false)).toEqual([0, ROUNDS * TICK_MS])
})
testReleased("all the time that programs have computed is counted, and each once", async () => {
  expect(await counted(true)).toEqual([0, 2 * ROUNDS * TICK_MS])
})
testReleased("a driver that waits before the first program runs has used no CPU time", async () => {
  let now = RAN_MS
  class SlowStart extends SuspendHost {
    protected override enter(image: Image): void {
      // Setting up the first program took the whole slice. Its driver waits before any program has stopped.
      if (this.counters.turns === 0) now += TICK_MS
      super.enter(image)
    }
  }
  const host = await bootReleased({ Host: SlowStart, sliceMs: 1 })
  const clock = spyOn(performance, "now").mockImplementation(() => now)
  try {
    const stdout = (): void => {
      now += TICK_MS
    }
    const { status } = await sh(host, "echo", { stdout, atOnce: true })
    expect(status).toBe(0)
    expect(host.counters.turns).toBeGreaterThan(0)
    expect(host.kernel.ranIn(host.kernel.worker)).toBe(TICK_MS)
  } finally {
    clock.mockRestore()
    host.stop()
  }
})
