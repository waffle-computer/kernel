/** The Worker ends, or its call is cut off, at each step of a publication. */
import "../../../../kernel/core-install.ts"
import { afterAll, expect } from "bun:test"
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

class Stopped extends Error {}

/** The same Worker's core, which stops before the step of this number. */
function stopping(file: Mapped) {
  let left = Infinity
  const { kernel } = file.h.world
  const core = new CheckedCore(file.program.core.modules, kernel, () => {
    if (left-- === 0) throw new Stopped()
  })
  return { core, at: (step: number): void => void (left = step) }
}
function isStopped(work: () => void): boolean {
  try {
    work()
    return false
  } catch (error) {
    if (error instanceof Stopped) return true
    throw error
  }
}

for (const change of [Change.File, Change.Program]) {
  for (const isLost of [false, true]) {
    const how = isLost ? "a Worker that ends" : "a call that is cut off"
    testStops(
      `${how} leaves all of a publication or nothing (${Change[change]})`,
      () => {
        const file = new Mapped()
        const { core, at } = stopping(file)
        const other = file.h.other.kernel.core
        if (!(other instanceof RustCore)) throw new Error("the other Worker has no core")
        const { caller, core: own } = file.program
        const call = callsOf({ ...file.program, core })
        const touches = change === Change.Program
        const { brings } = file.facts()
        const seen = { before: 0, after: 0 }
        let step = 0
        for (; step < MOST_STEPS; step++) {
          file.asInstalled(brings)
          const before = file.facts()
          const stopped = file.hold(change, () => {
            at(step)
            const cut = isStopped(() => {
              const answer = call.mapping_publish(caller, file.part, brings, touches)
              expect(answer).toBe(0)
            })
            at(Infinity)
            if (cut && isLost) other.takeOver(own.worker)
            else if (cut) core.abandon()
            expect(file.h.world.lockHolder).toBe(0)
            return cut
          })
          const after = file.facts()
          expect(after.isOpen).toBe(false)
          const isDone = after.brings !== brings
          if (!isDone) expect(after).toEqual(before)
          if (isDone) expect(after.brings).toBe(brings + 1n)
          if (isDone) expect(after.isOfImage).toBe(!touches)
          if (isDone && touches) expect(after.contents).toBeGreaterThan(before.contents)
          seen[isDone ? "after" : "before"]++
          if (!stopped) break
        }
        expect(step).toBeGreaterThan(0)
        expect(step).toBeLessThan(MOST_STEPS)
        expect(seen.before).toBeGreaterThan(0)
        expect(seen.after).toBeGreaterThan(0)
        console.log(`${how}, ${Change[change]}: ${step} steps`, seen)
      },
      ALL_STEPS_HANG_MS,
    )
  }
}

testStops("an exchange that is cut off while it publishes has not touched the file's bytes", () => {
  const file = new Mapped()
  const { core, at } = stopping(file)
  const { run, map, data } = scene()
  data[copy] = 7
  run.note(copy, 1)
  const before = file.facts()
  file.hold(
    Change.Program,
    (held) => {
      at(0)
      expect(() => run.exchange(map, held)).toThrow(Stopped)
      at(Infinity)
      expect(file.facts()).toEqual(before)
      expect([file.home[0], file.marks[0]]).toEqual([0, 0n])
      // The program can't try again, because its twin says that the file has the byte. So it ends. Others go on.
      core.abandon()
      expect(held.brings).toBe(before.brings)
    },
    file.program,
    core,
  )
  expect(file.hold(Change.Program, (held) => held.raise(), file.page)).toBe(before.brings + 1n)
})
