/** A Worker counts its time as the page does, whatever its browser says about when it began. */
import { afterEach, expect, test } from "bun:test"
import { sharedNow } from "../../../store/clock.ts"
import { newTables } from "../../../kernel/core/tables.ts"
import { tellClock } from "../../../kernel/worker/page-clock.ts"
import { AREAS } from "../core/builds.ts"
import { beganIn, kernelLayout } from "../../../kernel/tables/memory.ts"
import { newMemory } from "../core.ts"
import { SKEW_MS } from "./skew.ts"

const CLOSE_MS = 0.2
/** `Date.now` leaves out a part of a millisecond, and `wallNow` believes it to one more. */
const DATE_MS = 3
/** Hundreds of questions, each with some turns on a processor that has other work. */
const SLOW_MS = 60_000
let worker: Worker | undefined
afterEach(() => worker?.terminate())

const start = (script: URL): Worker => {
  worker = new Worker(script)
  tellClock(worker)
  return worker
}

test("a Worker whose clock is wrong gets the page's", async () => {
  const from = { shared: sharedNow(), wall: Date.now() }
  const told = await new Promise<{ before: number; shared: number; wall: number }>((resolve) => {
    start(new URL("./skewed-clock.ts", import.meta.url)).onmessage = ({ data }) => resolve(data)
  })
  expect(told.before).toBeGreaterThan(from.shared + SKEW_MS - CLOSE_MS)
  expect(told.shared).toBeGreaterThan(from.shared - CLOSE_MS)
  expect(told.shared).toBeLessThan(sharedNow() + CLOSE_MS)
  expect(told.wall).toBeGreaterThan(from.wall - DATE_MS)
  expect(told.wall).toBeLessThan(Date.now() + DATE_MS)
})
test(
  "a program that asks without an end is not waited for any more after a while",
  async () => {
    const mostAnswers = await new Promise<number>((resolve) => {
      start(new URL("./greedy-clock.ts", import.meta.url)).onmessage = ({ data }) => resolve(data)
    })
    expect(mostAnswers).toBe(1)
  },
  SLOW_MS,
)

const MEMORIES = {
  TypeScript: newMemory,
  Rust: (at) => newTables(at, AREAS).tables.buffer as unknown as SharedArrayBuffer,
} satisfies Record<string, typeof newMemory>
test.each(Object.entries(MEMORIES))(
  "the memory for the core in %s says when its system began",
  (_, make) => {
    const before = sharedNow()
    const [began] = beganIn(make(kernelLayout()))
    expect(began).toBeGreaterThanOrEqual(before)
    expect(began).toBeLessThanOrEqual(sharedNow())
  },
)
