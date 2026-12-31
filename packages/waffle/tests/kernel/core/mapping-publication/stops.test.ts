/** The Worker ends, or its call is cut off, at each step of a publication. */
import "../../../../kernel/core-install.ts"
import { afterAll, expect } from "bun:test"
import { EINTR } from "../../../../core/control/errno.ts"
import { Busy, Turn } from "../../../../kernel/shared-memory/calls.ts"
import { Change } from "../../../../kernel/shared-memory/publication.ts"
import { RustCore } from "../../core.ts"
import { CheckedCore } from "../checked.ts"
import { ALL_STEPS_HANG_MS, chooseForFile, testSteps } from "../../scene.ts"
import { Core } from "../builds.ts"
import { copy, scene } from "../../shared-memory/fixture.ts"
import { callsOf, Mapped } from "./fixture.ts"

const chosen = await chooseForFile(afterAll)
const testStops = chosen === Core.TYPESCRIPT ? testSteps.skip : testSteps
const MOST_STEPS = 500
const MIDWAY = 30

class Stopped extends Error {}

/** The same Worker's core, which stops before the step of this number. */
function stopping(file: Mapped, onStop = (): void => {}) {
  let left = Infinity
  const { kernel } = file.h.world
  const core = new CheckedCore(file.program.core.modules, kernel, () => {
    if (left-- !== 0) return
    onStop()
    throw new Stopped()
  })
  return { core, at: (step: number): void => void (left = step) }
}
type Stopping = ReturnType<typeof stopping>

function isStopped(work: () => void): boolean {
  try {
    work()
    return false
  } catch (error) {
    if (error instanceof Stopped) return true
    throw error
  }
}

function otherCore({ h }: Mapped): RustCore {
  const { core } = h.other.kernel
  if (!(core instanceof RustCore)) throw new Error("the other Worker has no core")
  return core
}

/** One publication that is cut off at this step, and then taken back. False when it was over before. */
function attempt(
  file: Mapped,
  { core, at }: Stopping,
  change: Change,
  isLost: boolean,
  step: number,
): boolean {
  const { program, part } = file
  const { brings } = file.facts()
  const { mapping_publish } = callsOf({ ...program, core })
  const publish = (): void => {
    const touches = change === Change.Program
    expect(mapping_publish(program.caller, part, brings, touches)).toBe(0)
  }
  file.busy(Busy.Take)
  at(step)
  const cut = isStopped(publish)
  at(Infinity)
  if (cut && isLost) otherCore(file).takeOver(program.core.worker)
  if (cut && !isLost) core.abandon()
  expect(file.h.world.lockHolder).toBe(0)
  // Nobody else gives back what a lost Worker had.
  if (cut && isLost) expect(file.holder).toBe(0)
  else file.busy(Busy.Release)
  return cut
}

/** Whether all of it has happened. Otherwise nothing has. */
function isWhole(file: Mapped, before: ReturnType<Mapped["facts"]>, change: Change): boolean {
  const after = file.facts()
  expect(after.isOpen).toBe(false)
  if (after.brings === before.brings) {
    expect(after).toEqual(before)
    return false
  }
  const touches = change === Change.Program
  expect(after).toMatchObject({ brings: before.brings + 1n, isOfImage: !touches })
  expect(after.contents > before.contents).toBe(touches)
  return true
}

function everyStep(change: Change, isLost: boolean): void {
  let file = new Mapped()
  let stop = stopping(file)
  const { brings } = file.facts()
  const seen = { before: 0, after: 0 }
  let step = 0
  for (let goesOn = true; goesOn && step < MOST_STEPS; step++) {
    file.asInstalled(brings)
    const before = file.facts()
    goesOn = attempt(file, stop, change, isLost, step)
    seen[isWhole(file, before, change) ? "after" : "before"]++
    // Its program can't go on, so the next one is lost in another world.
    if (goesOn && isLost) {
      file = new Mapped()
      stop = stopping(file)
    }
  }
  expect(step).toBeLessThan(MOST_STEPS)
  expect(seen.before).toBeGreaterThan(0)
  expect(seen.after).toBeGreaterThan(0)
  console.log(`${Change[change]}, ${isLost ? "lost" : "cut off"}: ${step - 1} steps`, seen)
}

const cases = [Change.File, Change.Program].flatMap((change) => [
  { change, isLost: false, how: "a call that is cut off" },
  { change, isLost: true, how: "a Worker that ends" },
])
for (const { change, isLost, how } of cases)
  testStops(
    `${how} leaves all of a publication or nothing (${Change[change]})`,
    () => everyStep(change, isLost),
    ALL_STEPS_HANG_MS,
  )

/** The first one is before the lock, and the other one in the middle of the change. */
for (const [step, hasLock] of [
  [0, false],
  [MIDWAY, true],
] as const)
  testStops(`an exchange that is cut off at step ${step} ends its program and nobody else`, () => {
    const file = new Mapped()
    const { h, page, part, program } = file
    const { caller, calls } = program
    let holder = 0
    const { core, at } = stopping(file, () => void (holder = h.world.lockHolder))
    const { run, map, data } = scene()
    data[copy] = 7
    run.note(copy, 1)
    file.busy(Busy.Take)
    const before = file.facts()
    const held = file.publication(Change.Program, program, core)
    at(step)
    expect(() => run.exchange(map, held)).toThrow(Stopped)
    at(Infinity)
    expect(holder !== 0).toBe(hasLock)
    // The twin says that the file has the byte, so another exchange would lose it.
    expect([data[map.copy], data[map.twin]]).toEqual([7, 7])
    expect([file.home[0], file.marks[0]]).toEqual([0, 0n])
    expect(file.facts()).toEqual(before)
    expect(h.world.lockHolder).toBe(0)
    expect(file.holder).toBe(program.core.worker + 1)
    // This gives Busy back too.
    expect(calls.call("mapping_turn", caller, Turn.Torn, 0)).toBe(0)
    expect(file.holder).toBe(0)
    expect(calls.call("mapping_turn", caller, Turn.In, 0)).toBe(-EINTR)
    expect(calls.call("mapping_busy", caller, part, Busy.Take)).toBe(-EINTR)
    expect(file.holder).toBe(0)
    expect(file.hold(Change.Program, (next) => next.raise(), page)).toBe(before.brings + 1n)
    expect(file.holder).toBe(0)
  })
