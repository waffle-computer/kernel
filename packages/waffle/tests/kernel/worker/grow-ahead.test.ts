/** How the memory of a program grows: in few steps, never above its maximum, and at least by what is missing. */
import { expect, test } from "bun:test"
import { growAhead } from "../../../kernel/worker/grow-ahead.ts"

const BEGAN = { initial: 40, maximum: 16_384 }

/** A memory that grows as `growAhead` says, up to `room` pages in all. */
function memory(began: { initial: number; maximum: number | undefined }, room = Infinity) {
  const steps: number[] = []
  const asked: number[] = []
  let has = began.initial
  const add = (pages: number): boolean => {
    asked.push(pages)
    if (has + pages > Math.min(room, began.maximum ?? Infinity)) return false
    has += pages
    steps.push(has)
    return true
  }
  const need = (pages: number): boolean => pages <= has || growAhead(began, has, pages - has, add)
  return { steps, asked, need }
}

test("a program that grows by single pages up to its maximum needs few steps", () => {
  const { steps, asked, need } = memory(BEGAN)
  for (let pages = BEGAN.initial; pages <= BEGAN.maximum; pages++) expect(need(pages)).toBe(true)
  expect(steps.length).toBeLessThan(25)
  // The last ones too: none is refused, and none is for a single page.
  expect(asked.length).toBe(steps.length)
  expect(steps.at(-1)).toBe(BEGAN.maximum)
  expect(need(BEGAN.maximum + 1)).toBe(false)
})

test("half of what it has grown comes ahead", () => {
  const { steps, need } = memory(BEGAN)
  need(41)
  need(141)
  expect(steps).toEqual([41, 141 + 50])
})

test("it gets what it needs when there is no room for more", () => {
  const { steps, need } = memory(BEGAN, 1040)
  expect(need(1000)).toBe(true)
  expect(need(1040)).toBe(true)
  expect(need(1041)).toBe(false)
  expect(steps).toEqual([1000, 1040])
})

test("without a maximum it grows the same way", () => {
  const { steps, need } = memory({ initial: 0, maximum: undefined })
  need(100)
  expect(steps).toEqual([150])
})
