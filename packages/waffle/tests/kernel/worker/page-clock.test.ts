/** A Worker counts its time as the page does, whatever its browser says about when it began. */
import { afterEach, expect, test } from "bun:test"
import { sharedNow } from "../../../store/clock.ts"
import { tellClock } from "../../../kernel/worker/page-clock.ts"
import { SKEW_MS } from "./skew.ts"

const CLOSE_MS = 0.2
/** `Date.now` leaves out a part of a millisecond, and `wallNow` believes it to one more. */
const DATE_MS = 3
let worker: Worker | undefined
afterEach(() => worker?.terminate())

const start = (name: string): Worker => {
  worker = new Worker(new URL(name, import.meta.url).href)
  tellClock(worker)
  return worker
}

test("a Worker whose clock is wrong gets the page's", async () => {
  const from = { shared: sharedNow(), wall: Date.now() }
  const told = await new Promise<{ before: number; shared: number; wall: number }>((resolve) => {
    start("./skewed-clock.ts").onmessage = ({ data }) => resolve(data)
  })
  expect(told.before).toBeGreaterThan(from.shared + SKEW_MS - CLOSE_MS)
  expect(told.shared).toBeGreaterThan(from.shared - CLOSE_MS)
  expect(told.shared).toBeLessThan(sharedNow() + CLOSE_MS)
  expect(told.wall).toBeGreaterThan(from.wall - DATE_MS)
  expect(told.wall).toBeLessThan(Date.now() + DATE_MS)
})
test("a program that asks without an end does not hold the page up", async () => {
  const greedy = start("./greedy-clock.ts")
  // The page answers this message for as long as it means to, and gets to the timer only after that.
  await new Promise((resolve) => greedy.addEventListener("message", resolve, { once: true }))
  await new Promise((resolve) => setTimeout(resolve, 1))
})
