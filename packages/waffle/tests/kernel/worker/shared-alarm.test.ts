/** The alarm belongs to the process: every thread can set, read and stop it, and it outlives the thread that has set it. As on Linux. */
import { ProgramStarts } from "../program-start.ts"
import { WorkerJobs } from "../worker-jobs.ts"
import { endProcess, forkProcess } from "../processes.ts"
import { afterAll, expect, test } from "bun:test"
import { type AlarmSetting, alarmOf } from "../../../kernel/tables/alarms.ts"
import { P, ProcState, Signal, THREAD_OVER } from "../../../kernel/tables/layout.ts"
import { readAlarm, ringAlarm, setAlarm } from "../core.ts"
import { comparisonKernel } from "../host-reply.ts"
import { chooseForFile } from "../scene.ts"
import { auditKernel } from "../audit/kernel.ts"
import {
  ORDERS,
  PROGRAM,
  type Scene,
  type Thread,
  Who,
  ended,
  exec,
  leave,
  mask,
  outcome,
  pending,
  runs,
  scene,
} from "./exec-scene.ts"

await chooseForFile(afterAll)

const { ALRM } = Signal
const [LONG_MS, SOON_MS] = [60_000, 0.01] as const
const HANG_MS = 10_000
const EVERYBODY = Object.values(Who)

const nothing = (): AlarmSetting => ({ left: 0, every: 0 })
function set({ kernel, slot }: Thread, left: number, every = 0): AlarmSetting {
  const old = nothing()
  const next = { left, every }
  if (kernel.core) expect(kernel.core.exchangeAlarm(slot, old, next)).toBe(true)
  else setAlarm(comparisonKernel(kernel), slot, next, old)
  return old
}
function read({ kernel, slot }: Thread): AlarmSetting {
  const now = nothing()
  if (kernel.core) expect(kernel.core.exchangeAlarm(slot, now)).toBe(true)
  else readAlarm(comparisonKernel(kernel), slot, now)
  return now
}
const at = ({ kernel, slot }: Thread): number => alarmOf(kernel, slot)
function ring({ kernel, slot }: Thread): number {
  if (!kernel.core) return ringAlarm(comparisonKernel(kernel), slot)
  expect(kernel.core.ringAlarm(slot)).toBe(true)
  return alarmOf(kernel, slot)
}
const keepers = (all: Scene): readonly Who[] => EVERYBODY.filter((who) => at(all[who]) !== Infinity)
/** What is left of an alarm that is due and hasn't rung yet. */
const DUE_MS = 1e-3
/** `thread` can be any of the process. One that never comes to its end fails here, and doesn't wait for good. */
function ringOnceDue(thread: Thread): number {
  const end = performance.now() + HANG_MS
  while (read(thread).left > DUE_MS) expect(performance.now()).toBeLessThan(end)
  return ring(thread)
}

test("another thread reads the alarm, sets it anew and stops it", () => {
  const { page, first, second, third } = scene()
  expect(set(first, LONG_MS, 250)).toEqual(nothing())
  const seen = read(second)
  expect(seen.every).toBe(250)
  expect(seen.left).toBeGreaterThan(LONG_MS / 2)
  expect(seen.left).toBeLessThanOrEqual(LONG_MS)
  expect(set(third, 2 * LONG_MS).every).toBe(250)
  expect(read(first).left).toBeGreaterThan(LONG_MS)
  expect(set(second, 0).left).toBeGreaterThan(LONG_MS)
  for (const thread of [first, second, third]) {
    expect(read(thread)).toEqual(nothing())
    expect(at(thread)).toBe(Infinity)
  }
  expect(auditKernel(page)).toEqual([])
})

test("only the thread that has set it last rings it", () => {
  const all = scene()
  const { first, second, page, slot } = all
  mask(first, ALRM)
  mask(second, ALRM)
  mask(all.third, ALRM)
  set(first, SOON_MS)
  set(second, SOON_MS)
  expect(keepers(all)).toEqual([Who.Second])
  expect(ringOnceDue(first)).toBe(Infinity)
  expect(pending(page, slot)).toBe(0)
  expect(ringOnceDue(second)).toBe(Infinity)
  expect(pending(page, slot)).toBe(1 << ALRM)
  expect(read(first)).toEqual(nothing())
})
test("one that isn't due doesn't ring", () => {
  const { first, page, slot } = scene()
  set(first, LONG_MS)
  expect(ring(first)).toBe(at(first))
  expect(read(first).left).toBeGreaterThan(0)
  expect(pending(page, slot)).toBe(0)
  expect(page.proc(slot, P.Kill)).toBe(0)
})
test("one that rings again and again stays set", () => {
  const { first, second } = scene()
  mask(first, ALRM)
  mask(second, ALRM)
  set(first, SOON_MS, LONG_MS)
  expect(ringOnceDue(first)).toBeGreaterThan(performance.now() + LONG_MS / 2)
  expect(read(second).every).toBe(LONG_MS)
})
/** How far a time may be off, because the shared clock counts from 1970. */
const ROUNDING_DIGITS = 2
test("one that rings late keeps its beat, and what it has missed doesn't follow", () => {
  // In the middle between two of them.
  const LATE_MS = 5.5
  for (const every of [1, 2, 10]) {
    const { first } = scene()
    mask(first, ALRM)
    set(first, SOON_MS, every)
    const due = at(first)
    while (performance.now() < due + LATE_MS);
    const rung = performance.now()
    const beats = (ring(first) - due) / every
    expect(beats).toBeCloseTo(Math.round(beats), ROUNDING_DIGITS)
    expect(due + beats * every).toBeGreaterThan(rung)
    expect(beats).toBeLessThanOrEqual((performance.now() - due) / every + 1)
  }
})
test("one that is due and hasn't rung yet is still set", () => {
  const { first, second } = scene()
  set(first, SOON_MS)
  while (performance.now() <= at(first));
  expect(read(second).left).toBe(DUE_MS)
})

/** One thread ends by itself. Another one sees to the alarm after that, and has been woken if it didn't before. */
function endsAlone(all: Scene, who: Who, left: readonly Who[]): void {
  const wakeOf = (one: Who): number => all.page.proc(all[one].slot, P.Wake)
  const wakes = new Map(left.map((one) => [one, wakeOf(one)]))
  const before = left.find((one) => at(all[one]) !== Infinity)
  endProcess(all[who].kernel, all[who].slot, THREAD_OVER)
  const after = left.filter((one) => at(all[one]) !== Infinity)
  expect(after).toHaveLength(1)
  const [keeper] = after as [Who]
  if (keeper !== before) expect(wakeOf(keeper)).not.toBe(wakes.get(keeper)!)
}
test("when threads end by themselves, one of those that go on sees to it, and wakes for that", () => {
  const courses = ORDERS.flatMap((order) => EVERYBODY.map((setter) => ({ order, setter })))
  for (const { order, setter } of courses) {
    const all = scene()
    set(all[setter], LONG_MS)
    endsAlone(all, order[0]!, order.slice(1))
    endsAlone(all, order[1]!, order.slice(2))
    expect(auditKernel(all.page)).toEqual([])
  }
})

/** A new thread, which one Worker takes or which waits for one. */
function spawn({ first, second, page }: Scene, state: ProcState): number {
  new WorkerJobs(second.kernel).setIdle(state === ProcState.Running)
  const tid = new ProgramStarts(first.kernel).spawnThread(first.slot, PROGRAM, 0)
  expect(tid).toBeGreaterThan(0)
  const slot = first.kernel.nextThread(first.slot)
  expect(slot).toBeGreaterThanOrEqual(0)
  expect(page.proc(slot, P.Thread)).toBe(tid)
  expect(page.proc(slot, P.State)).toBe(state)
  return slot
}
test("one that still waits for a Worker doesn't get it while another one runs", () => {
  const { Ready, Running } = ProcState
  // The newest thread comes first in the list.
  for (const states of [
    [Ready, Running],
    [Running, Ready],
  ]) {
    const all = scene()
    const { first, second, third, page, slot } = all
    new WorkerJobs(third.kernel).setIdle(false)
    const threads = states.map((state) => spawn(all, state))
    for (const thread of [second, third]) endProcess(thread.kernel, thread.slot, THREAD_OVER)
    expect(threads.map((thread) => page.proc(thread, P.State))).toEqual(states)
    set(first, LONG_MS)
    endProcess(first.kernel, first.slot, THREAD_OVER)
    expect(page.proc(slot, P.AlarmBy) - 1).toBe(threads[states.indexOf(Running)]!)
  }
})

test("it goes on with the next program, whoever has set it, calls exec and leaves last", () => {
  const pairs = EVERYBODY.flatMap((setter) => EVERYBODY.map((caller) => ({ setter, caller })))
  const courses = ORDERS.flatMap((order) => pairs.map((pair) => ({ order, ...pair })))
  for (const { order, setter, caller } of courses) {
    const all = scene()
    set(all[setter], LONG_MS, 250)
    exec(all[caller])
    for (const who of order) leave(all[who])
    expect(outcome(all)).toBe(runs())
    const program = { slot: all.slot, kernel: all.next }
    expect(at(program)).toBeLessThan(Infinity)
    expect(at(program)).toBeGreaterThan(performance.now())
    expect(read(program).every).toBe(250)
  }
})
test("one that is due while the threads leave ends the next program, which has no handler", () => {
  const all = scene()
  const { first, second, third } = all
  set(third, SOON_MS)
  exec(second)
  for (const thread of [third, first, second]) leave(thread)
  const jobs = new WorkerJobs(all.next)
  expect(jobs.nextJob()).toBe(all.slot)
  jobs.finishJob(all.slot)
  ringOnceDue({ slot: all.slot, kernel: all.next })
  expect(all.page.proc(all.slot, P.Kill)).toBe(ALRM)
  endProcess(all.next, all.slot, ALRM)
  expect(ended(all.page.proc(all.slot, P.Status))).toBe(ended(ALRM))
})
test("a child doesn't get it", () => {
  const { first } = scene()
  set(first, LONG_MS)
  expect(read(first).left).toBeGreaterThan(0)
  const child = forkProcess(first.kernel, first.slot)
  expect(child).toBeGreaterThanOrEqual(0)
  expect(first.kernel.proc(child, P.Parent)).toBe(first.slot)
  expect(read({ slot: child, kernel: first.kernel })).toEqual(nothing())
})
