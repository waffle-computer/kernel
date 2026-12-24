/** The keys that wait on the page for room in the kernel. */
import { expect, test } from "bun:test"
import { Typed } from "../../../../../kernel/terminals/typed.ts"
import { lettersOf } from "./looking.ts"

const MOST = 65_536

/** Takes at most `most` bytes at a time, and remembers them. */
function taker(most: number) {
  const got: number[] = []
  const take = (bytes: Uint8Array): number => {
    const part = bytes.subarray(0, most)
    got.push(...part)
    return part.length
  }
  return { got, take }
}

test("it keeps so much and no more, however it comes", () => {
  const typed = new Typed()
  expect(typed.add(lettersOf(MOST - 1))).toBe(MOST - 1)
  expect(typed.add(lettersOf(5))).toBe(1)
  expect(typed.add(lettersOf(5))).toBe(0)
})
test("bytes keep their order when room comes little by little", () => {
  const typed = new Typed()
  const all = lettersOf(5 * MOST)
  const { got, take } = taker(1000)
  for (let at = 0; got.length < all.length;) {
    at += typed.add(all.subarray(at, at + 7001))
    typed.pour(take)
  }
  expect(typed.isEmpty).toBe(true)
  expect(Buffer.from(got).equals(all)).toBe(true)
})
test("the caller may use its bytes again at once", () => {
  const typed = new Typed()
  const own = lettersOf(3)
  typed.add(own)
  own.fill(0)
  const { got, take } = taker(3)
  typed.pour(take)
  expect(got).toEqual(Array.from(lettersOf(3)))
})
test("whoever waits for room goes on when some is there, and at the end", async () => {
  const typed = new Typed()
  await typed.room()
  typed.add(lettersOf(MOST))
  let isThere = false
  const room = typed.room().then(() => (isThere = true))
  expect(typed.pour(() => 0)).toBe(false)
  await Bun.sleep(0)
  expect(isThere).toBe(false)
  expect(typed.pour(taker(1).take)).toBe(true)
  await room
  typed.add(lettersOf(1))
  const last = typed.room()
  typed.end()
  await last
  expect(typed.isEmpty).toBe(true)
})
