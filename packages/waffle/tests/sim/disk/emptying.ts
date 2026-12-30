/** The same partial fills, interruptions and competing truncates on either core. */
import { expect, test } from "bun:test"
import { SOURCE_WORDS } from "../../../kernel/tables/files.ts"
import { PAGE, STEP_PAGES, WRITE_PAGES } from "../../../kernel/tables/store.ts"
import { HANG_MS } from "../seed-tests.ts"
import { Ended } from "./calls.ts"

export const PAGES = 2 * STEP_PAGES + 88
const FILL_STEPS = Math.ceil(PAGES / WRITE_PAGES)
export const BYTES = new Uint8Array(PAGES * PAGE - 100)
for (let i = 0; i < BYTES.length; i++) BYTES[i] = (i * 31 + (i >> 12)) | 1
export const SOURCE = Int32Array.from({ length: SOURCE_WORDS }, (_, i) => i - 3)
export const PATH = "/late"
export const LONGEST = 4 * 2 ** 30

export interface World {
  readonly empties: { afterStep?: () => void; empty(): void; shorten(size: number): void }
  fill(steps: number): void
  shorten(size: number): void
  look(): Uint8Array | undefined
}
type MakeWorld = (there: number) => World
function expectNoHole(bytes: Uint8Array | undefined): void {
  if (bytes) expect(Buffer.compare(bytes, BYTES.subarray(0, bytes.length))).toBe(0)
}

/** So many steps of the one that fills between any two of the other one. */
const PACES = [0, 1, 3, 4, 5, 6, 8, FILL_STEPS]
/** So many of its steps before the other one begins. */
const LEADS = [0, 1, 4, 8, FILL_STEPS - 1]
/** With more steps than that, neither gets done. */
const STEPS_MOST = 200

interface Schedule {
  readonly pace: number
  readonly name: string
  readonly pages: number
}

function each(
  world: MakeWorld,
  there: number,
  use: (world: World, schedule: Schedule) => void,
): void {
  for (const lead of LEADS) {
    // Both fillers start at page zero, so the longer prefix covers the shorter one.
    const pages = Math.max(there, lead) * WRITE_PAGES
    for (const pace of PACES) {
      const made = world(there)
      made.fill(lead)
      use(made, { pace, pages, name: `${lead} steps before, ${pace} in between` })
    }
  }
}

function interruptEmptying(world: MakeWorld, there: number, last: number): void {
  let interrupted = 0
  each(world, there, ({ empties, fill, look }, { pace, pages, name }) => {
    let steps = 0
    empties.afterStep = () => {
      fill(pace)
      if (++steps === last) throw new Ended()
    }
    try {
      empties.empty()
      if (pages > last * STEP_PAGES) throw new Error(`missed interruption at step ${last}: ${name}`)
    } catch (error) {
      if (!(error instanceof Ended)) throw error
      interrupted++
    }
    expectNoHole(look())
    // Whoever wants the file then finds what is left, or all of it.
    fill(2 * FILL_STEPS)
    const bytes = look()
    expect(bytes).toBeDefined()
    expectNoHole(bytes)
  })
  expect(interrupted).toBeGreaterThan(0)
}

function finishEmptying({ empties, fill, look }: World, { pace, name }: Schedule): void {
  let steps = 0
  empties.afterStep = () => {
    if (steps++ > STEPS_MOST) throw new Error(`neither gets done: ${name}`)
    fill(pace)
    expectNoHole(look())
  }
  empties.empty()
  fill(FILL_STEPS + 1)
  expect(look()).toEqual(new Uint8Array(0))
}

function finishes(world: MakeWorld, there: number): void {
  test(
    `both come to an end, and the file is empty, with ${there} steps from before`,
    () => each(world, there, finishEmptying),
    HANG_MS,
  )

  for (const last of [1, 2]) {
    test(
      `emptying ends after step ${last}, with ${there} steps from before`,
      () => {
        interruptEmptying(world, there, last)
      },
      HANG_MS,
    )
  }
}

export function testEmptying(world: MakeWorld): void {
  for (const there of [0, FILL_STEPS - 1]) finishes(world, there)
  test(
    "one that shortens the file to a part meets one that empties it, and one that fills it",
    () => shortenWhileFilling(world),
    HANG_MS,
  )
}

const PART = 3 * PAGE + 100

function shortenDuringEmptying(
  { empties, fill, look, shorten }: World,
  { pace, pages, name }: Schedule,
): void {
  let shortened = false
  empties.afterStep = () => {
    fill(pace)
    expectNoHole(look())
    if (shortened) return
    shorten(PART)
    expect(look()).toEqual(BYTES.subarray(0, PART))
    shortened = true
  }
  empties.empty()
  if (pages > STEP_PAGES) expect(shortened, name).toBe(true)
  expect(look()).toEqual(new Uint8Array(0))
}

function fillDuringShortening({ empties, fill, look }: World, { pace }: Schedule): void {
  empties.afterStep = () => {
    fill(pace)
    expectNoHole(look())
  }
  empties.shorten(PART)
  expect(look()).toEqual(BYTES.subarray(0, PART))
}

function shortenWhileFilling(world: MakeWorld): void {
  for (const there of [0, 1, FILL_STEPS - 1]) {
    each(world, there, shortenDuringEmptying)
    each(world, there, fillDuringShortening)
  }
}
