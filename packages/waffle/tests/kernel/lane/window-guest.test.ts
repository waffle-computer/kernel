/** What a program sends ahead of a call is behind the window for that call, and nowhere for any other one. */
import { expect, test } from "bun:test"
import { E2BIG, EFAULT, Gathered } from "../../../kernel/abi/wire.ts"
import { WindowGuest } from "../../../kernel/lane/window-guest.ts"
import { AheadRoom } from "../../../kernel/lane/ahead-room.ts"
import {
  AHEAD_BYTES,
  WINDOW_BYTES,
  WINDOW_START,
  WRITE_BYTES,
} from "../../../kernel/lane/layout.ts"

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
    guest.send(from, end - from, all.length, WINDOW_START, false)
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
    expect(() => guest.send(at, bytes, total, WINDOW_START, false)).toThrow(RangeError)
})

const newGuest = (room: AheadRoom): WindowGuest =>
  new WindowGuest(new SharedArrayBuffer(WINDOW_BYTES), room)
/** The first bytes of a write of 1 MiB, or of a request of 4 MiB. */
const writes = (guest: WindowGuest): boolean => guest.send(0, 8, WRITE_BYTES, WINDOW_START, true)
const requests = (guest: WindowGuest): boolean => guest.send(0, 8, AHEAD_BYTES, WINDOW_START, false)
/** How many more writes find room now. They all end again. */
function writesLeft(room: AheadRoom): number {
  const guests: WindowGuest[] = []
  for (let guest = newGuest(room); writes(guest); guest = newGuest(room)) guests.push(guest)
  for (const guest of guests) guest.end()
  return guests.length
}
const ROOM = (3 * AHEAD_BYTES) / WRITE_BYTES

test("writes of every length share one buffer, and a program finds nothing of an earlier one there", () => {
  const room = new AheadRoom()
  const [first, second] = [newGuest(room), newGuest(room)]
  first.bytes.fill(1)
  for (let at = 0; at < WRITE_BYTES; at += 65536)
    first.send(at, 65536, WRITE_BYTES, WINDOW_START, true)
  const { buffer } = first.part(WINDOW_BYTES, WRITE_BYTES)!
  first.forget()
  const total = WRITE_BYTES / 2
  second.bytes.fill(2)
  second.send(0, 10, total, WINDOW_START, true)
  expect(second.part(WINDOW_BYTES, 10)).toEqual(new Uint8Array(10).fill(2))
  expect(second.part(WINDOW_BYTES, 10)!.buffer).toBe(buffer)
  for (const bytes of [11, total, WRITE_BYTES])
    expect([second.part(WINDOW_BYTES, bytes), second.take(WINDOW_BYTES, bytes)]).toEqual([
      undefined,
      undefined,
    ])
  expect(second.addString(new Gathered(), WINDOW_BYTES, total)).toBe(-EFAULT)
  // Nor can it leave some out, and have the others count.
  expect(() => second.send(20, 10, total, WINDOW_START, true)).toThrow(RangeError)
})
test("all programs together have a limit, and a request still finds room when no write does", () => {
  const room = new AheadRoom()
  const guests = Array.from({ length: ROOM }, () => newGuest(room))
  expect(guests.map(writes)).toEqual(Array(ROOM).fill(true))
  const [late, starts] = [newGuest(room), newGuest(room)]
  expect(writes(late)).toBe(false)
  expect(late.part(WINDOW_BYTES, 1)).toBeUndefined()
  expect(requests(starts)).toBe(true)
  expect(requests(late)).toBe(false)
  starts.forget()
  guests[0]!.forget()
  expect(writes(late)).toBe(true)
  for (const guest of guests.concat(late)) guest.end()
  expect(writesLeft(room)).toBe(ROOM)
})
test("what the engine has no memory for doesn't count", () => {
  let isFull = true
  const room = new AheadRoom((bytes) => {
    if (isFull) throw new RangeError("Array buffer allocation failed")
    return new Uint8Array(bytes)
  })
  const guest = newGuest(room)
  for (let i = 0; i <= ROOM; i++) expect([writes(guest), requests(guest)]).toEqual([false, false])
  isFull = false
  expect(writesLeft(room)).toBe(ROOM)
})
test("what calls keep while their handlers run counts too, until they or the program are over", () => {
  const room = new AheadRoom()
  const guest = newGuest(room)
  const inside = [0, 1, 2].map(() => {
    expect(writes(guest)).toBe(true)
    return guest.putAside()
  })
  expect(writesLeft(room)).toBe(ROOM - 3)
  // The innermost handler has sent something as well, and jumps out.
  writes(guest)
  inside.pop()!()
  expect(writesLeft(room)).toBe(ROOM - 3)
  guest.forget()
  expect(writesLeft(room)).toBe(ROOM - 2)
  guest.end()
  expect(writesLeft(room)).toBe(ROOM)
  // A handler that comes back after that gives nothing back twice.
  inside.pop()!()
  guest.forget()
  expect(writesLeft(room)).toBe(ROOM)
})
