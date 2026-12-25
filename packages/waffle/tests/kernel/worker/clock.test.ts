/** The time that a program has run, which `times` and `getrusage` tell. One thread plays all Workers. */
import { expect, test } from "bun:test"
import { makeWorld, newWorker, OTHER } from "../world.ts"
import { Host } from "../../../kernel/worker/host.ts"
import { Job, P, type Task } from "../core.ts"
import { SuspendHost } from "../../../kernel/worker/suspend-host.ts"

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
    putAway: () => {},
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
