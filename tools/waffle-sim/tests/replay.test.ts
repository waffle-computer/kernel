import { expect, test } from "bun:test"
import {
  OverrideDecisions,
  overridesOf,
  RecordedDecisions,
  ReplayDivergence,
  type RecordedPick,
} from "../decisions.ts"
import { forTrace } from "../properties.ts"
import type { World } from "../world.ts"
import type * as asyncProgram from "./programs/async.ts"
import { failureOf, simulate, testProgram } from "./simulate.ts"

const program = await testProgram<typeof asyncProgram>("async")
const DELAYS = [0, 20, 300]

/** Three pages whose calls and replies race. */
async function race(world: World): Promise<void> {
  const pages = ["a", "b", "c"].map((id) => world.spawn(id, program))
  const sleeps = pages.map((page, index) =>
    world.call(page, "sleep", (exports) => exports.sleep(index)),
  )
  world.note(await Promise.all(sleeps))
}

function picksOf(lines: readonly string[]): readonly RecordedPick[] {
  return lines.flatMap((line) => (JSON.parse(line) as { picks?: RecordedPick[] }).picks ?? [])
}

const recorded = await simulate(race, { seed: 11n, delays: DELAYS })

function replay(scenario: typeof race, picks: readonly RecordedPick[]) {
  const decisions = new RecordedDecisions(picks)
  return simulate(scenario, { seed: 11n, delays: DELAYS, decisions, expected: recorded.lines })
}

test("a seed gives the same trace every time, whatever ran before it", async () => {
  await simulate(race, { seed: 99n, delays: DELAYS })
  const again = await simulate(race, { seed: 11n, delays: DELAYS })
  expect(again.lines).toEqual(recorded.lines)
  expect(again.hash).toBe(recorded.hash)
  const other = await simulate(race, { seed: 12n, delays: DELAYS })
  expect(other.hash).not.toBe(recorded.hash)
})

test("a trace replays to the same bytes", async () => {
  const again = await replay(race, picksOf(recorded.lines))
  expect(again.hash).toBe(recorded.hash)
})

test("the overrides of a run reproduce it without its seed's schedule", async () => {
  const decisions = new OverrideDecisions(overridesOf(picksOf(recorded.lines)))
  const again = await simulate(race, { seed: 11n, delays: DELAYS, decisions })
  expect(again.hash).toBe(recorded.hash)
})

test("a replay refuses a run that asks for another decision", async () => {
  const extra = async (world: World): Promise<void> => {
    world.pick("not in the trace", 2)
    await race(world)
  }
  const failure = await failureOf(replay(extra, picksOf(recorded.lines)))
  expect(failure).toBeInstanceOf(ReplayDivergence)
  expect(String(failure)).toContain(
    "was delay of 3, but the replay asked for not in the trace of 2",
  )
})

test("a replay refuses a run that does something else with the same decisions", async () => {
  const renamed = async (world: World): Promise<void> => {
    world.note("an extra fact")
    await race(world)
  }
  const failure = await failureOf(replay(renamed, picksOf(recorded.lines)))
  expect(String(failure)).toMatch(/^ReplayDivergence: Line 1 was/)
})

test("a stack in the text of an error is not in the trace", async () => {
  const runAt = (address: string) =>
    simulate(
      async (world: World): Promise<void> => {
        const text = `no memory\n    at add (${address})`
        world.note(text)
        world.note({ error: new Error(text) })
        await race(world)
      },
      { seed: 11n, delays: DELAYS },
    )
  const [one, other] = [await runAt("blob:1"), await runAt("blob:2")]
  expect(other.lines).toEqual(one.lines)
  expect(one.lines[0]).toContain("no memory")
})

test("what a text says before a stack is in the trace, also after its first line", async () => {
  const runWith = (file: string) =>
    simulate(
      async (world: World): Promise<void> => {
        const text = `files are missing\n${file}\n    at check (blob:1)`
        world.note(text)
        world.note({ error: new Error(text) })
        await race(world)
      },
      { seed: 11n, delays: DELAYS },
    )
  const [first] = (await runWith("/a")).lines
  expect(first!.match(/\/a/g)).toHaveLength(2)
  expect(first).not.toContain("blob:")
})

test("a trace leaves out only the stack of a failure", () => {
  const detail = "files are missing\n/a\n  2 more\n\nat the last look"
  const violation = { property: "files", cause: "contents are gone", detail }
  expect(forTrace(violation)).toEqual(violation)
  expect(forTrace({ ...violation, detail: `${detail}\n    at check (blob:1)\n/b` })).toEqual(
    violation,
  )
})

test("a replay refuses to leave decisions unused", async () => {
  const picks = picksOf(recorded.lines).concat([["delay", DELAYS.length, 1]])
  const decisions = new RecordedDecisions(picks)
  await simulate(race, { seed: 11n, delays: DELAYS, decisions })
  expect(() => decisions.assertUsed()).toThrow("1 recorded decisions were never asked for")
})

test("a replay refuses a decision taken out of the trace", async () => {
  const picks = picksOf(recorded.lines).slice(0, -1)
  const failure = await failureOf(replay(race, picks))
  expect(String(failure)).toMatch(/^ReplayDivergence: Decision \d+ \(.*\) is not in the trace$/)
})

test.each([-1, 0.5, DELAYS.length])("a replay refuses the choice %p of 3", async (choice) => {
  const picks = picksOf(recorded.lines).map(([stream, options]): RecordedPick => [
    stream,
    options,
    choice,
  ])
  const failure = await failureOf(replay(race, picks))
  expect(String(failure)).toMatch(/^ReplayDivergence: Decision 0 \(.*\) cannot be /)
})
