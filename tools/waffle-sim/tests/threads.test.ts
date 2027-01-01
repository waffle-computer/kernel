import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type CampaignOptions, runCampaign } from "../campaign.ts"
import { parseSeed } from "../random.ts"
import { JobKind } from "../shard.ts"
import type { Asides } from "../threads/baton.ts"
import { caseOf, withPlan } from "../threads/cases.ts"
import { End } from "../threads/control.ts"
import type { Case, Lab } from "../threads/lab.ts"
import { openLab, ThreadProperty, ThreadRunner } from "../threads/runner.ts"
import { Happened } from "../threads/subject.ts"
import type { ThreadSuite } from "../threads/suite.ts"
import { formatTrace, parseTrace, type TraceEnd } from "../trace.ts"
import { Op } from "../threads/realm.ts"
import { runInWorker } from "../worker-process.ts"
import type { GatePlan } from "./programs/gate.ts"
import { Observed } from "./programs/thread-errors.ts"
import { forms, TOUCHED } from "./programs/forms.ts"
import { Heard, Place, Queue, Scene, type ScenePlan, TIMES } from "./programs/scenes.ts"
import { gate, gateWithAStack, gateWithOneError } from "./suites/gate.ts"
import { threadErrors } from "./suites/thread-errors.ts"

const MAIN = join(import.meta.dir, "suites", "main.ts")
/** Finds no fault of the run itself: its process has to be stopped. */
const STAND_STILL = "stand-still"
const SEEDS = 300
/** Only for a run that hangs. */
const HANG_MS = 60_000
const out = await mkdtemp(join(tmpdir(), "waffle-sim-"))

const scenes: ThreadSuite<ScenePlan> = {
  name: "scenes",
  program: join(import.meta.dir, "programs", "scenes.ts"),
  always: [],
  sometimes: [],
  mutants: [],
  changes: [],
  actors: 2,
  length: 100,
  limit: 100_000,
  holdups: { seeds: 0, actors: 0, odds: [0], oddsAtRisk: [0], ms: [1] },
  plan: () => ({ scene: Scene.EVENTS }),
  actorsOf: () => 2,
  smaller: () => [],
}
let lab: Lab<ScenePlan>
beforeAll(async () => {
  lab = (await openLab(scenes)).lab
})
afterAll(async () => {
  lab.close()
  await rm(out, { recursive: true, force: true })
})

const HEARD: ReadonlySet<number> = new Set(Object.values(Heard))
type Detail = Omit<ScenePlan, "scene"> &
  Partial<Pick<Case<ScenePlan>, "asides" | "pauses" | "deaths">>
/** One scene with no pauses, if nothing else is said, so that only the order of the two actors is left to the seed. */
function play(scene: Scene, seed = 1n, { asides, pauses = [], deaths = [], ...rest }: Detail = {}) {
  const plan = { scene, ...rest }
  const one: Case<ScenePlan> = { ...caseOf(scenes, seed), plan, pauses, asides, deaths }
  const { end, message, notes: all, hash } = lab.run(one, true)
  const said = all.filter(({ kind }) => kind >= 0)
  const heard = all
    .filter(({ kind }) => HEARD.has(kind))
    .map(({ kind, a, b, d }) => [kind, a, b, d])
  const notes = said.map(({ kind, a }) => [kind, a] as const)
  const missed = all.filter(({ kind }) => kind === Happened.MISSED)
  const held = all.filter(({ kind }) => kind === Happened.HELD)
  const kinds = said.map(({ kind }) => kind)
  return { end, message, missed, held, heard, hash, notes, kinds }
}
const seeds = Array.from({ length: 20 }, (_, seed) => BigInt(seed))

const additions = ({ adds }: GatePlan): number => adds.reduce((sum, count) => sum + count, 0)

const violationOf = (trace: string) =>
  (JSON.parse(trace.trimEnd().split("\n").at(-1)!) as TraceEnd).violation

function campaign(options: Partial<CampaignOptions> = {}) {
  const all = Array.from({ length: SEEDS }, (_, seed) => BigInt(seed))
  const defaults = { main: MAIN, suite: gate as ThreadSuite, seeds: all, jobs: 1, out }
  return runCampaign({ ...defaults, requireCoverage: true, ...options })
}

test("fresh processes and any number of shares give the same runs", async () => {
  const [once, shared, last] = await Promise.all([
    campaign(),
    campaign({ jobs: 3 }),
    campaign({ seeds: [BigInt(SEEDS - 1)], requireCoverage: false }),
  ])
  expect(once.problems).toEqual([])
  expect(shared.runs).toEqual(once.runs)
  expect(shared.hash).toBe(once.hash)
  expect(last.runs).toEqual(once.runs.slice(-1))
})

test("what a thread reads of an error of the engine is the same number in each process", async () => {
  const one = () => campaign({ suite: threadErrors as ThreadSuite, seeds: [1n, 2n] })
  const [first, second] = await Promise.all([one(), one()])
  expect(first.problems).toEqual([])
  expect(first.failures).toEqual([])
  expect(second.runs).toEqual(first.runs)
})

test("what a subject reads of such an error while the trace is written has no frames either", async () => {
  const { program } = threadErrors
  const fails = {
    name: "fails",
    file: program,
    find: "Observed.SAME, isSame,",
    replace: "Observed.SAME, false,",
  }
  const runner = await ThreadRunner.open({ ...threadErrors, changes: [fails] })
  const { violation, lines } = await runner.runSeed(1n)
  runner.close()
  expect(violation?.property).toBe(Observed.SAME)
  const said = lines.filter((line) => line.includes("InvalidCharacterError"))
  expect(said.length).toBeGreaterThan(2)
  expect(said.filter((line) => line.includes("blob:"))).toEqual([])
})

test.each(gate.mutants.filter(({ name }) => name !== STAND_STILL).map(({ name }) => name))(
  "the planted defect %s is found, made smaller and replayed",
  async (mutant) => {
    const report = await campaign({ mutant, jobs: 2 })
    expect(report.problems).toEqual([])
    const [failure] = report.failures
    const text = await Bun.file(failure!.minimized).text()
    const { input } = parseTrace(text).subject
    const { property, cause } = failure!.violation
    expect(violationOf(text)).toMatchObject({ property, cause })
    const { plan, asides } = input as Case<GatePlan>
    expect(asides).toBeUndefined()
    const found = caseOf(gate, parseSeed(failure!.seed)).plan
    const hasLess = additions(plan) < additions(found)
    expect(hasLess || failure!.minimizedEvents < failure!.events).toBe(true)
    const changed = join(out, `${mutant}-changed.jsonl`)
    // Its first event, or its end when the setup has thrown and there is none.
    await Bun.write(changed, text.replace(/"(what|accesses)":"/, "$&NOT_"))
    const [same, another] = await Promise.all(
      [failure!.minimized, changed].map((path) =>
        runInWorker(MAIN, { kind: JobKind.REPLAY, path }),
      ),
    )
    expect(same!.problem).toBeUndefined()
    expect(another!.problem).toMatch(/^ReplayDivergence: Line \d+ was/)
  },
  HANG_MS,
)

test("a check that fails only the first time is no pass, and the seed is named", async () => {
  const runner = await ThreadRunner.open(gateWithOneError)
  const run = () => runner.runCase(0n, caseOf(gateWithOneError, 0n))
  try {
    expect(run).toThrow(
      /^a case of seed 0x0{16} did not fail in the same way again: .*"threads\.no-error".*no memory/,
    )
    expect(run().violation).toBeUndefined()
  } finally {
    runner.close()
  }
})

test("a failure stays the same one when its error has a deeper stack, also in a replay", async () => {
  const runner = await ThreadRunner.open(gateWithAStack)
  const saysAfter = (runs: number) => ({
    property: ThreadProperty.NO_ERROR,
    cause: "Error: no memory",
    // All of what this run says.
    detail: "Error: no memory\n3 pages" + "\n    at the check".repeat(runs),
  })
  try {
    const { violation, lines, hash } = runner.runCase(0n, caseOf(gateWithAStack, 0n))
    expect(violation).toEqual(saysAfter(2))
    expect(violationOf(formatTrace(lines))).toEqual(saysAfter(0))
    const again = await runner.replay(parseTrace(formatTrace(lines)))
    expect(again.violation).toEqual(saysAfter(3))
    expect(again.hash).toBe(hash)
  } finally {
    runner.close()
  }
})

test("a thread that does not give its turn back fails the campaign, and the seed is named", async () => {
  const report = await campaign({ mutant: STAND_STILL, stallMs: 1_500 })
  expect(report.problems[0]).toMatch(/during seed 0x[\da-f]{16}, so the process was stopped/)
  expect(report.failures).toEqual([])
})

test("the seed decides the order, the chances and the time", () => {
  const hashes = seeds.map((seed) => play(Scene.TERMINATE, seed).hash)
  expect(new Set(hashes).size).toBeGreaterThan(seeds.length / 2)
  expect(seeds.map((seed) => play(Scene.TERMINATE, seed).hash)).toEqual(hashes)
  const [chance] = play(Scene.CHANCE).notes
  expect(play(Scene.CHANCE).notes).toEqual([chance!])
  expect(play(Scene.CHANCE, 2n).notes).not.toEqual([chance!])
})

test("the setup has a clock that stands still, and no chances", () => {
  const kinds = seeds.flatMap((seed) => play(Scene.SETUP, seed).kinds)
  expect(kinds).toHaveLength(seeds.length)
  expect(new Set(kinds).size).toBe(1)
})

test("a time limit passes on the clock of the run", () => {
  const { end, notes } = play(Scene.TIME_LIMIT)
  expect(end).toBe(End.FINISHED)
  expect(notes).toEqual([[1, 1000]])
})

test("events of one actor come in the order of their time", () => {
  for (const seed of seeds) expect(play(Scene.EVENTS, seed).kinds).toEqual([0, 1, 2, 5])
})

test("messages of one sender keep their order", () => {
  for (const seed of seeds)
    expect(play(Scene.MESSAGES, seed).notes).toEqual([
      [1, 1],
      [1, 2],
      [1, 3],
    ])
})

test("tasks of one kind keep their order", () => {
  for (const seed of seeds) {
    const { notes } = play(Scene.QUEUES, seed)
    for (const queue of Object.values(Queue))
      expect(notes.filter(([kind]) => kind === queue).map(([, i]) => i)).toEqual([0, 1, 2])
  }
})

test("any of the kinds may come first", () => {
  const first = new Set(seeds.map((seed) => play(Scene.QUEUES, seed).kinds[0]))
  expect(first).toEqual(new Set([Queue.LATE, Queue.CHANNEL, Queue.WORD]))
})

test("whoever sleeps for longest is woken first", () => {
  for (const seed of seeds) expect(play(Scene.OLDEST, seed).kinds).toEqual([0])
})

test("a wait that may take no time is over at once", () => {
  expect(play(Scene.NO_TIME).kinds).toEqual([1])
})

test("others come in between two plain accesses", () => {
  const looks = seeds.flatMap((seed) => play(Scene.LOOK_TWICE, seed).kinds)
  expect(looks).toContain(1)
  // The two halves of `+=` are two of them, so an addition of somebody else can be lost.
  const sums = seeds.flatMap((seed) => play(Scene.ADD, seed).kinds)
  expect(sums).toHaveLength(seeds.length)
  expect(Math.min(...sums)).toBeLessThan(2 * TIMES)
})

test("an actor that is doomed ends after so many accesses", () => {
  for (const seed of seeds) {
    const { end, kinds } = play(Scene.DOOM, seed)
    expect(end).toBe(End.FINISHED)
    expect(kinds[0]).toBeGreaterThanOrEqual(TIMES)
    expect(kinds[0]).toBeLessThan(100 * TIMES)
  }
})

test("an actor is put aside now and then, when the case says so", () => {
  const asides: Asides = { odds: 0.5, oddsAtRisk: 0.5, ms: [1], who: [1] }
  const { held } = play(Scene.TERMINATE, 1n, { asides })
  expect(held.length).toBeGreaterThan(0)
  expect(new Set(held.map(({ actor }) => actor))).toEqual(new Set([1]))
  expect(play(Scene.TERMINATE).held).toEqual([])
})

test("a terminated actor touches nothing once it is gone", () => {
  for (const seed of seeds)
    expect(play(Scene.TERMINATE, seed)).toMatchObject({ end: End.FINISHED, kinds: [1] })
})

test("nobody ends or comes in at an access that is no step", () => {
  for (const seed of seeds) expect(play(Scene.QUIET, seed)).toMatchObject({ kinds: [1] })
})

test("a page may not sleep, and its promise of a wake is kept", () => {
  for (const seed of seeds) expect(play(Scene.PAGE, seed)).toMatchObject({ end: End.FINISHED })
  // In some orders the word changes before the page looks at it.
  expect(seeds.map((seed) => play(Scene.PAGE, seed).kinds)).toContainEqual([1, 1])
})

test("a sleeper that only its time limit has helped is named, unless somebody woke it", () => {
  const silent = seeds.map((seed) => play(Scene.SILENT_CHANGE, seed))
  const late = silent.filter(({ kinds }) => kinds[0] === 1)
  expect(late.length).toBeGreaterThan(0)
  for (const { missed } of late) expect(missed).toMatchObject([{ actor: 0, a: 1, b: 0 }])
  for (const seed of seeds)
    expect(play(Scene.TOLD_CHANGE, seed)).toMatchObject({ kinds: [0], missed: [] })
})

test("every way to name one element is a step", () => {
  expect(play(Scene.FORMS).end).toBe(End.FINISHED)
  const touched = Array.from(lab.accesses()).filter(({ address }) => address === TOUCHED)
  expect(touched).toHaveLength(forms.length)
})

test("whatever would go past the scheduler is refused", () => {
  const { end, message, kinds } = play(Scene.REFUSED)
  expect(kinds).toHaveLength(18)
  expect(kinds).not.toContain(0)
  // The scene catches each of them, and still it does not pass.
  expect(end).toBe(End.THREW)
  expect(message).toMatch(/^Error: The simulator has no /)
})

test("copies do what those of the browser do", () => {
  for (const seed of seeds)
    expect(play(Scene.COPIES, seed).kinds).toEqual(
      // All eight, two of them, and whether each copy at the ends is right.
      [
        [9, 8, 8, 1, 2, 3, 4, 0],
        [1, 2],
        [1, 1, 1, 1, 1, 1, 1],
      ].flat(),
    )
})

test("others may find a copy half done, and it is whole when the one that makes it is gone", () => {
  const all = Array.from({ length: 200 }, (_, seed) => play(Scene.HALF_COPY, BigInt(seed)).notes)
  expect(all.some(([seen]) => seen![1] === 1)).toBe(true)
  for (const [, atTheEnd] of all) expect(atTheEnd).toEqual([1, 0])
})

test("a copy is finished by an actor that is told to stop while it stands still in the middle", () => {
  // Each time it makes the two halves and looks once.
  const pauses = Array.from({ length: 100 }, (_, i) => [1, 3 * i + 2, 1] as const)
  const all = seeds.map((seed) => play(Scene.HALF_COPY, seed, { pauses }))
  for (const { end, notes } of all) {
    expect(end).toBe(End.FINISHED)
    expect(notes[1]).toEqual([1, 0])
  }
  // Some are told before they have begun.
  expect(all.filter(({ held }) => held.length > 0).length).toBeGreaterThan(seeds.length / 2)
})

test("code is not cut off in the middle of a copy, but at the next access", () => {
  expect(play(Scene.CUT_IN_A_COPY).notes).toEqual([
    [0, 0],
    [1, 1],
    [2, 1],
  ])
})

test("the record says which words a copy has touched, and other contents make another run", () => {
  const { hash } = play(Scene.COPY_OF, 1n, { value: 3 })
  const copies = Array.from(lab.accesses(), ({ op, address, value }) => [op, address, value])
  expect(copies).toEqual([
    [Op.WRITE_MANY, 1, 1],
    [Op.WRITE_MANY, 2, 2],
    [Op.READ_MANY, 1, 1],
    [Op.READ_MANY, 2, 2],
  ])
  expect(play(Scene.COPY_OF, 1n, { value: 3 }).hash).toBe(hash)
  expect(play(Scene.COPY_OF, 1n, { value: 4 }).hash).not.toBe(hash)
})

test("a copy that does not fit is refused before anything is written", () => {
  expect(play(Scene.TOO_FAR)).toMatchObject({ end: End.FINISHED, kinds: [1, 1, 1, 1, 1, 0] })
})

test("a list of numbers keeps its fractions on the way into shared memory", () => {
  expect(play(Scene.FRACTIONS).kinds).toEqual([1, 1])
})

test("a watch hears of stores that change a word, also of those that a copy makes", () => {
  for (const seed of seeds)
    expect(play(Scene.STORED, seed).heard).toEqual([
      [Heard.STORED, 1, 0, 7],
      [Heard.READ, 1, 7, 0],
      [Heard.STORED, 1, 7, 8],
      [Heard.CHANGED, 2, 0, 5],
      // `set`, then `fill`, and then `copyWithin`.
      [Heard.STORED, 1, 8, 6],
      [Heard.STORED, 2, 5, 6],
      [Heard.STORED, 4, 0, 6],
    ])
})

test("a watch hears of loads and reads, of sleeps, of those that did not begin, and of wakes", () => {
  const { heard } = play(Scene.HEARD)
  expect(heard).toEqual([
    [Heard.LOADED, 4, 0, 0],
    // Not of the byte that is read after it.
    [Heard.READ, 4, 0, 0],
    [Heard.STAYS_AWAKE, 4, 0, 0],
    [Heard.SLEEPS, 4, 2, 0],
    [Heard.WAKES, 4, 0, 0],
  ])
})

test.each(Object.values(Place))(
  "an error in %s ends the run, although nobody waits for it",
  (place) => {
    for (const seed of seeds)
      expect(play(Scene.LOST_ERROR, seed, { place })).toMatchObject({
        end: End.THREW,
        message: `Error: lost in ${place}`,
      })
  },
)

test("an error that somebody has reported ends the run, although that one is ended before its next event", () => {
  for (const seed of seeds)
    expect(play(Scene.GONE_WITH_AN_ERROR, seed)).toMatchObject({
      end: End.THREW,
      message: "Error: reported before the end",
    })
})

// Bun ends the thread of whoever leaves such a promise behind, and each of these runs needs the one that comes in its place.
test("a promise that is rejected and that nobody handles ends the run", () => {
  for (const seed of seeds) {
    const { end, message } = play(Scene.LOST_PROMISE, seed)
    expect(end).toBe(End.THREW)
    expect(message).toContain("a promise was rejected, and nobody handled that")
  }
})

test("the error of one actor ends the run also when nobody waits for what another one does", () => {
  for (const seed of seeds)
    expect(play(Scene.OTHER_FAILS, seed)).toMatchObject({
      end: End.THREW,
      message: "Error: the second one fails",
    })
})

test("the others go on when an actor is ended whose work nobody waits for", () => {
  for (const seed of seeds)
    expect(play(Scene.ENDS_UNHEARD, seed)).toMatchObject({ end: End.FINISHED, kinds: [1] })
})

// Without `bun test` this run passes. Here nobody can tell the end from an error that the actor makes while it tidies up.
test("a promise that ends with an actor that may tidy up fails the run, and the message names that cause", () => {
  for (const seed of seeds) {
    const { end, message } = play(Scene.ENDS_UNHEARD, seed, { goesOn: TIMES })
    expect(end).toBe(End.THREW)
    expect(message).toContain("If its end is that error, nothing is wrong")
  }
})

test("a run in new threads is the same as in the old ones", () => {
  const { hash } = play(Scene.OTHER_FAILS)
  const before = play(Scene.QUEUES)
  play(Scene.ENDS_UNHEARD)
  expect(play(Scene.QUEUES)).toEqual(before)
  expect(play(Scene.OTHER_FAILS).hash).toBe(hash)
})

test("code is cut off once, before the access that was asked for, and goes on after that", () => {
  const { end, notes } = play(Scene.CUT_OFF)
  expect(end).toBe(End.FINISHED)
  expect(notes).toEqual([
    [1, 3],
    [1, 3],
    [2, 3 + TIMES],
  ])
})

test("what an ended actor's code catches lets it tidy up with so many accesses, and no more", () => {
  // Two of them say how much it had worked.
  for (const seed of seeds)
    expect(play(Scene.TIDIES_UP, seed)).toMatchObject({
      end: End.FINISHED,
      notes: [
        [1, 0],
        [1, TIMES - 2],
      ],
    })
  for (const seed of seeds)
    for (const scene of [Scene.TIDIES_NOTHING, Scene.ENDS_IN_A_TIMER, Scene.ENDS_IN_A_PROMISE])
      expect(play(scene, seed)).toMatchObject({ end: End.FINISHED, notes: [[1, 0]] })
})

test("an actor that sleeps for good while it tidies up is gone after a while", () => {
  // In its work, and at the word that nobody changes.
  for (const step of [3, TIMES + 2]) {
    const { end, notes } = play(Scene.SLEEPS_AT_ITS_END, 1n, { deaths: [[1, step, TIMES]] })
    expect(end).toBe(End.FINISHED)
    expect(notes.map(([kind]) => kind)).toEqual([0, 2])
    expect(notes[1]![1]).toBeGreaterThan(1)
  }
})

test("nobody ends in a smaller plan that lets nobody end", async () => {
  const runner = await ThreadRunner.open(gate)
  try {
    const cases = Array.from({ length: SEEDS }, (_, seed) => caseOf(gate, BigInt(seed)))
    const mortal = cases.filter(({ deaths }) => deaths.length > 0)
    expect(mortal.length).toBeGreaterThan(0)
    for (const one of mortal) {
      const smaller = withPlan(gate, one, { ...one.plan, isMortal: false })
      expect(runner.runCase(0n, smaller).violation).toBeUndefined()
    }
  } finally {
    runner.close()
  }
})
