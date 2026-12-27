import { afterAll, beforeAll, expect, test } from "bun:test"
import { join } from "node:path"
import type { Case, Lab } from "../threads/lab.ts"
import { caseOf } from "../threads/cases.ts"
import { End } from "../threads/control.ts"
import { openLab } from "../threads/runner.ts"
import type { ThreadSuite } from "../threads/suite.ts"
import { stepped } from "./programs/stepped-module.ts"
import {
  ANSWER,
  CHANGED,
  HALF_A_COPY,
  HALF_A_FILL,
  Scene,
  STORED,
  type SteppedPlan,
  TIMES,
} from "./programs/stepped.ts"

const suite: ThreadSuite<SteppedPlan> = {
  name: "stepped",
  program: join(import.meta.dir, "programs", "stepped.ts"),
  always: [],
  sometimes: [],
  mutants: [],
  changes: [],
  wasm: stepped,
  actors: 2,
  length: 100,
  limit: 100_000,
  holdups: { seeds: 0, actors: 0, odds: [0], oddsAtRisk: [0], ms: [1] },
  plan: () => ({ scene: Scene.ADD }),
  actorsOf: () => 2,
  smaller: () => [],
}
let lab: Lab<SteppedPlan>
beforeAll(async () => {
  lab = (await openLab(suite)).lab
})
afterAll(() => lab.close())

/** One scene with no pauses, so that only the order of the two actors is left to the seed. */
function play(scene: Scene, seed = 1n) {
  const one: Case<SteppedPlan> = { ...caseOf(suite, seed), plan: { scene }, pauses: [] }
  const { end, message, notes: all, hash } = lab.run(one, true)
  const notes = all.filter(({ kind }) => kind >= 0).map(({ kind, a, b, d }) => [kind, a, b, d])
  return { end, message, hash, notes, kinds: notes.map(([kind]) => kind!) }
}
const seeds = Array.from({ length: 20 }, (_, seed) => BigInt(seed))

test("others come in between two accesses of a module, and not in the middle of one", () => {
  const sums = seeds.flatMap((seed) => play(Scene.ADD, seed).kinds)
  expect(sums).toHaveLength(seeds.length)
  expect(Math.min(...sums)).toBeLessThan(2 * TIMES)
  for (const seed of seeds) expect(play(Scene.ADD_AT_ONCE, seed).kinds).toEqual([2 * TIMES])
})

test("the same seed gives the same accesses", () => {
  const hashes = seeds.map((seed) => play(Scene.ADD, seed).hash)
  expect(new Set(hashes).size).toBeGreaterThan(1)
  expect(seeds.map((seed) => play(Scene.ADD, seed).hash)).toEqual(hashes)
})

test("a watch hears of each word that a module changes, whatever size its access has", () => {
  for (const seed of seeds)
    expect(play(Scene.STORED, seed).notes).toEqual([
      [ANSWER, 42, 0, 0],
      [STORED, 0, 0, 1],
      [CHANGED, 0, 1, 2],
      [STORED, 0, 2, 0x102],
      // A fill, and then a copy.
      [STORED, 1, 0, 0x1010101],
      [STORED, 2, 0, 0x1010101],
      [STORED, 0, 0x102, 0x1010101],
    ])
})

test("nobody comes in at an access of a module that is no step", () => {
  play(Scene.QUIET)
  expect(Array.from(lab.accesses()).filter(({ actor }) => actor === 0)).toEqual([])
})

test("the setup has the same code without steps", () => {
  expect(play(Scene.SET_UP).kinds).toEqual([TIMES])
  expect(Array.from(lab.accesses())).toHaveLength(1)
})

test("a module wakes whoever sleeps in JavaScript", () => {
  const woken = seeds.map((seed) => play(Scene.WAKE, seed).kinds.toSorted())
  expect(woken).toContainEqual([1, 2])
  // The other one may come so late that it has nothing to wait for.
  for (const kinds of woken) expect(kinds.at(-1)).toBe(2)
})

test("a module that waits by itself ends the run", () => {
  expect(play(Scene.WAIT)).toMatchObject({
    end: End.THREW,
    message: "Error: a module waits by itself, which the simulator doesn't know",
  })
})

test("others may find a fill or a copy of a module half done", () => {
  const kinds = Array.from({ length: 100 }, (_, seed) => play(Scene.HALVES, BigInt(seed)).kinds)
  expect(kinds.flat()).toContain(HALF_A_FILL)
  expect(kinds.flat()).toContain(HALF_A_COPY)
})

test("a copy of a module may overlap with what it copies", () => {
  for (const seed of seeds) expect(play(Scene.OVERLAP, seed).kinds).toEqual([0, 0])
})

test("a copy that overlaps has what others stored just before it", () => {
  const kinds = Array.from({ length: 1_000 }, (_, seed) => play(Scene.LATE, BigInt(seed)).kinds)
  expect(kinds.flat()).toContain(1)
})

test("a copy may begin and end in the middle of a word", () => {
  // Each of the five words changes once, because the halves meet where a word begins.
  expect(play(Scene.ODD).kinds).toEqual([STORED, STORED, STORED, STORED, STORED, 0])
})

test("a copy of a module that goes past the memory is an error", () => {
  expect(play(Scene.OUTSIDE)).toMatchObject({ end: End.THREW })
})

test("an actor that is ended in a module changes nothing after that, and has filled all or nothing", () => {
  for (const seed of seeds)
    expect(play(Scene.TERMINATE, seed)).toMatchObject({ end: End.FINISHED, notes: [[1, 1, 0, 0]] })
})

test("a call of a module is cut off before the access that was asked for", () => {
  const { end, notes } = play(Scene.CUT_OFF)
  expect(end).toBe(End.FINISHED)
  expect(notes).toEqual([
    [1, 1, 0, 0],
    [2, 2, 0, 0],
  ])
})
