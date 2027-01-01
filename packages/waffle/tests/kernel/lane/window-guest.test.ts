/** What a program sends ahead of a call is behind the window for that call, and nowhere for any other one. */
import { expect, test } from "bun:test"
import { E2BIG, EFAULT, Gathered } from "../../../kernel/abi/wire.ts"
import { WindowGuest } from "../../../kernel/lane/window-guest.ts"
import { AHEAD_BYTES, WINDOW_BYTES, WINDOW_START } from "../../../kernel/lane/layout.ts"

const TEXT = "behind"
const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text)
/** A program that has sent this text with its NUL, in two pieces. */
function sent(text = TEXT): WindowGuest {
  const guest = new WindowGuest(new SharedArrayBuffer(WINDOW_BYTES))
  send(guest, text)
  return guest
}
function send(guest: WindowGuest, text: string): void {
  const all = bytesOf(`${text}\0`)
  for (const [from, end] of [
    [0, 4],
    [4, all.length],
  ] as const) {
    guest.bytes.set(all.subarray(from, end), WINDOW_START)
    guest.send(from, end - from, all.length, WINDOW_START)
  }
}
const textAt = (guest: WindowGuest, at: number): string | number => {
  const into = new Gathered()
  const errno = guest.addString(into, at, 100)
  return errno < 0 ? errno : new TextDecoder().decode(into.bytes.subarray(0, into.length - 1))
}

test("its bytes are behind the window, and none follow them", () => {
  const guest = sent()
  expect(textAt(guest, WINDOW_BYTES)).toBe(TEXT)
  expect(guest.part(WINDOW_BYTES + 1, 6)).toEqual(bytesOf("ehind\0"))
  expect(guest.part(WINDOW_BYTES + 1, 7)).toBeUndefined()
  expect(guest.take(WINDOW_BYTES, 8)).toBeUndefined()
  expect(textAt(guest, WINDOW_BYTES + 7)).toBe(-EFAULT)
  expect(guest.pointers(WINDOW_BYTES, 0)).toBe(-E2BIG)
  // Nothing goes over the end of the window into them.
  expect(guest.part(WINDOW_BYTES - 1, 2)).toBeUndefined()
})
test("the calls of a handler have their own, and then the first ones are there again", () => {
  const guest = sent()
  guest.forget()
  send(guest, TEXT)
  const bringBack = guest.putAside()
  expect(guest.part(WINDOW_BYTES, 1)).toBeUndefined()
  for (const text of [TEXT.toUpperCase(), "another"]) {
    send(guest, text)
    expect(textAt(guest, WINDOW_BYTES)).toBe(text)
    guest.forget()
  }
  bringBack()
  expect(textAt(guest, WINDOW_BYTES)).toBe(TEXT)
  guest.forget()
  expect(guest.part(WINDOW_BYTES, 1)).toBeUndefined()
})
test("a program that sends more than it says, or too much, gets an exception", () => {
  const guest = sent()
  for (const [at, bytes, total] of [
    [0, 8, 7],
    [4, 4, 7],
    [-1, 1, 7],
    [0, 1, AHEAD_BYTES + 1],
    [0, 1, -1],
  ] as const)
    expect(() => guest.send(at, bytes, total, WINDOW_START)).toThrow(RangeError)
})
