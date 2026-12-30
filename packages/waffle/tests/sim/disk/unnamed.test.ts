import { expect, test } from "bun:test"
import { Unnamed } from "./unnamed.ts"

/** Where pieces of the log are, and what follows their head. */
const [LOG, NEXT] = [100, 200] as const
const piece = (number: number, rest = 0): Uint8Array =>
  new Uint8Array(32).fill(number, 0, 16).fill(rest, 16)

function written(...blocks: readonly number[]): Unnamed {
  const unnamed = new Unnamed()
  unnamed.wrote(blocks)
  return unnamed
}

test("a commit names what was written before it once a flush has returned", () => {
  const unnamed = written(3)
  unnamed.logged(piece(1), LOG, false)
  unnamed.wrote([4])
  expect(unnamed.has(3)).toBe(true)
  unnamed.flushed()
  expect([3, 4].map((block) => unnamed.has(block))).toEqual([false, true])
})

test("a flush without a commit names nothing", () => {
  const unnamed = written(3)
  unnamed.flushed()
  expect(unnamed.has(3)).toBe(true)
})

test("the same commit once more names nothing that came after it", () => {
  const unnamed = written(3)
  unnamed.logged(piece(1), LOG, false)
  unnamed.flushed()
  unnamed.wrote([4])
  unnamed.logged(piece(1), LOG, true)
  unnamed.flushed()
  expect(unnamed.has(4)).toBe(true)
  unnamed.logged(piece(2), NEXT, false)
  unnamed.flushed()
  expect(unnamed.has(4)).toBe(false)
})

test("a commit that was forgotten names the same when it is written again", () => {
  const unnamed = written(3)
  unnamed.logged(piece(1), LOG, false)
  unnamed.forgot()
  unnamed.wrote([4])
  unnamed.flushed()
  expect(unnamed.has(3)).toBe(true)
  // Whatever the file still has of it.
  unnamed.logged(piece(1), LOG, true)
  unnamed.flushed()
  expect([3, 4].map((block) => unnamed.has(block))).toEqual([false, true])
})

test("a commit of somebody else names nothing of this tab", () => {
  const unnamed = written(3)
  unnamed.logged(piece(1), LOG, true)
  unnamed.flushed()
  expect(unnamed.has(3)).toBe(true)
})
