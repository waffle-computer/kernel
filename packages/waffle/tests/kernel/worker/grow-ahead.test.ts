/** How the memory of a program grows: in few steps, never above its maximum, and at least by what is missing. */
import { expect, test } from "bun:test"
import { PAGE_LIMIT } from "../../../kernel/worker/first-memory.ts"
import { growAhead } from "../../../kernel/worker/grow-ahead.ts"

const BEGAN = { initial: 40, maximum: 16_384 }

/** A memory that grows as `growAhead` says, up to `room` pages in all. */
function memory(began: { initial: number; maximum: number | undefined }, room = Infinity) {
  const steps: number[] = []
  const asked: number[] = []
  let has = began.initial
  const add = (pages: number): boolean => {
    asked.push(pages)
    if (has + pages > Math.min(room, began.maximum ?? PAGE_LIMIT)) return false
    has += pages
    steps.push(has)
    return true
  }
  const need = (pages: number): boolean => pages <= has || growAhead(began, has, pages - has, add)
  /** Needs one page more each time. */
  const growTo = (pages: number): void => {
    for (let wanted = has + 1; wanted <= pages; wanted++) expect(need(wanted)).toBe(true)
  }
  return { steps, asked, need, growTo }
}

test("a program that grows by single pages up to its maximum needs few steps", () => {
  const { steps, asked, need, growTo } = memory(BEGAN)
  growTo(BEGAN.maximum)
  expect(steps.length).toBeLessThan(25)
  // None of them was refused.
  expect(asked.length).toBe(steps.length)
  expect(steps.at(-1)).toBe(BEGAN.maximum)
  expect(need(BEGAN.maximum + 1)).toBe(false)
})

test("so does one that declares no maximum", () => {
  const { steps, asked, need, growTo } = memory({ initial: 40, maximum: undefined })
  growTo(PAGE_LIMIT)
  expect(steps.length).toBeLessThan(30)
  expect(asked.length).toBe(steps.length)
  expect(need(PAGE_LIMIT + 1)).toBe(false)
})

test("so does one for which there is less room than its maximum", () => {
  const { steps, need, growTo } = memory(BEGAN, 3000)
  growTo(3000)
  expect(steps.length).toBeLessThan(30)
  expect(need(3001)).toBe(false)
})

test("half of what it has grown comes ahead", () => {
  const { steps, need } = memory(BEGAN)
  need(41)
  need(141)
  expect(steps).toEqual([41, 141 + 50])
})

test("it gets what it needs when there is no room for more", () => {
  const { steps, asked, need } = memory(BEGAN, 1000)
  expect(need(1000)).toBe(true)
  expect(steps).toEqual([1000])
  expect(asked.at(-1)).toBe(1000 - BEGAN.initial)
  expect(need(1001)).toBe(false)
})
