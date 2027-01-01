/** The rooms of a program's threads for their exchanges, when it has more of them than its notes have rooms for. */
import { expect, test } from "bun:test"
import { NoteHeader } from "../../../../kernel/shared-memory/entry/notes.ts"
import { StoreNotes } from "../../../../kernel/shared-memory/exchange/contract.ts"
import { bind, copy, fileOf, page, programAt, roomAt, turn } from "../fixture.ts"
import { first, programOn, SteppedGuest } from "./rooms-fixture.ts"
import type { Order } from "./rooms-worker.ts"

const PAGES = copy / page
const MOST = PAGES + 16
const LATE = PAGES * page
const { room: ROOM, spare: SPARE } = StoreNotes
const RESERVED = Array.from({ length: StoreNotes.rooms }, (_, i) => roomAt(i))

function programWith(pages = PAGES, most = MOST) {
  const memory = new WebAssembly.Memory({ initial: most, maximum: most, shared: true })
  const size = Int32Array.of(pages)
  const header = new NoteHeader(memory, first)
  const { rooms, guest } = programOn(memory, size, header)
  const takes = (count: number): number[] => Array.from({ length: count }, () => rooms.take())
  return { memory, size, header, rooms, guest, takes }
}
type Program = ReturnType<typeof programWith>
/** What a fork gets, where the copy of the memory ends after `pages`. */
function copyOf({ memory }: Program, pages: number): Program {
  const copied = programWith(pages)
  new Uint8Array(copied.memory.buffer).set(new Uint8Array(memory.buffer, 0, pages * page))
  return copied
}

test("a thread that finds all reserved rooms taken gets one in a new page, and the next one the other half of it", () => {
  const { takes, size } = programWith()
  expect(takes(StoreNotes.rooms)).toEqual(RESERVED)
  expect(size[0]).toBe(PAGES)
  expect(takes(3)).toEqual([LATE, LATE + ROOM, LATE + page])
  expect(size[0]).toBe(PAGES + 2)
})

test("whoever comes later gets the room of one that has left, a reserved one first", () => {
  const { takes, rooms, size } = programWith()
  takes(StoreNotes.rooms + 5)
  rooms.give(LATE + ROOM)
  rooms.give(LATE + page)
  rooms.give(roomAt(7))
  expect(rooms.take()).toBe(roomAt(7))
  // One half of the third page is free too.
  const free = [LATE + ROOM, LATE + page, LATE + 2 * page + ROOM]
  expect(takes(3).toSorted((one, other) => one - other)).toEqual(free)
  expect(size[0]).toBe(PAGES + 3)
})

test("a program whose threads come and go doesn't grow", () => {
  const { takes, rooms, size } = programWith()
  takes(StoreNotes.rooms)
  for (let i = 0; i < 100; i++) for (const at of takes(4)) rooms.give(at)
  expect(size[0]).toBe(PAGES + 2)
})

test("a program that can't grow gets no room, and one once a thread has left", () => {
  const { takes, rooms, size } = programWith(MOST)
  takes(StoreNotes.rooms)
  expect(() => rooms.take()).toThrow(RangeError)
  expect(() => rooms.take()).toThrow("no room for the exchange")
  expect(size[0]).toBe(MOST)
  rooms.give(roomAt(3))
  expect(rooms.take()).toBe(roomAt(3))
})

test("a copy of a program begins with all rooms free, also those in pages", () => {
  const parent = programWith()
  parent.takes(StoreNotes.rooms + 4)
  const child = copyOf(parent, PAGES + 2)
  child.rooms.empty()
  expect(child.takes(StoreNotes.rooms)).toEqual(RESERVED)
  expect(child.takes(4).toSorted((one, other) => one - other)).toEqual([
    LATE,
    LATE + ROOM,
    LATE + page,
    LATE + page + ROOM,
  ])
  expect(child.size[0]).toBe(PAGES + 2)
  // The rows of the parent are its own.
  expect(parent.rooms.take()).toBe(LATE + 2 * page)
})

test("a copy that ends before the pages with rooms never uses what the program has there later", () => {
  const parent = programWith()
  parent.takes(StoreNotes.rooms + 4)
  for (const pages of [PAGES, PAGES + 1]) {
    const child = copyOf(parent, pages)
    child.rooms.empty()
    child.takes(StoreNotes.rooms)
    // The program itself takes the next page, and has a zero where a free room would say so.
    child.size[0]!++
    expect(child.rooms.take()).toBe((pages + 1) * page)
    expect(
      new Uint8Array(child.memory.buffer, pages * page, page).every((byte) => byte === 0),
    ).toBe(true)
  }
})

test("a list whose first room is in the copy and whose next one is not ends there", () => {
  const parent = programWith()
  parent.takes(StoreNotes.rooms + 2)
  const child = copyOf(parent, PAGES + 1)
  // Two pages came at once, and the later one is behind the other.
  const second = (LATE + ROOM + SPARE) / 4
  new Int32Array(child.memory.buffer)[second] = (LATE + page) / ROOM
  child.rooms.empty()
  child.takes(StoreNotes.rooms + 2)
  child.size[0]!++
  expect(child.rooms.take()).toBe(LATE + 2 * page)
})

test("whatever a program writes there, each room is inside its memory and the search ends", () => {
  // From 2 to 67 they touch what is reserved, and from 35 to 66 they are wholly in the reserved rooms.
  const touching = [2, 33, 34, 35, 40, 65, 66, 67]
  const outside = [MOST * 2, 131_071, 0x7fff_ffff, -1, -(2 ** 31)]
  const odd = [0, 1, PAGES * 2, MOST * 2 - 1].concat(touching, outside)
  for (const head of odd)
    for (const next of odd) {
      const { memory, takes, rooms, guest } = programWith(PAGES + 4)
      const words = new Int32Array(memory.buffer)
      for (let at = SPARE / 4; at < words.length; at += ROOM / 4) words[at] = next
      const longs = new BigUint64Array(memory.buffer, first - StoreNotes.header, 2)
      longs[1] = BigInt.asUintN(64, (BigInt(head) << 33n) | ((1n << 33n) - 1n))
      if (next === 33) rooms.empty()
      for (const at of takes(6)) {
        expect(at % ROOM).toBe(StoreNotes.header * Number(RESERVED.includes(at)))
        expect(at > 0 && at + ROOM <= guest.bytes.length).toBe(true)
        const isApart = at + ROOM <= first - StoreNotes.header || at >= roomAt(StoreNotes.rooms)
        expect(isApart || RESERVED.includes(at)).toBe(true)
        rooms.give(at)
      }
    }
})

test("the words of a room in a page lie where no exchange writes", () => {
  const bytes = StoreNotes.batch * StoreNotes.piece
  const from = LATE + page
  const { guest, size, rooms, takes } = programWith(PAGES, (from + 2 * bytes) / page)
  takes(StoreNotes.rooms)
  const room = rooms.take()
  size[0] = (from + 2 * bytes) / page
  const spare = guest.bytes.subarray(room + SPARE, room + StoreNotes.staged)
  const before = spare.slice()
  const run = bind(guest, { program: programAt(first), room })
  run.setTurn(turn)
  run.note(from, bytes)
  guest.bytes.fill(7, from, from + bytes)
  const file = fileOf(bytes)
  file.data.fill(9)
  file.marks.fill(file.raise())
  const map = { copy: from, twin: from + bytes, bytes, seen: 0n, brought: turn, alone: false }
  run.exchange(map, file)
  expect(file.data.every((byte) => byte === 7)).toBe(true)
  expect(spare).toEqual(before)
})

/**
 * One thread takes a room, and another one does so directly before the step `at` of the first. Undefined when there are fewer steps.
 * `free`: how many of the two rooms in the only page with rooms nobody has.
 */
function bothTake(free: number, at: number) {
  const { memory, size, header, rooms, takes } = programWith()
  takes(StoreNotes.rooms)
  const had = takes(2)
  for (const room of had.splice(0, free)) rooms.give(room)
  const guest = new SteppedGuest()
  const one = programOn(memory, size, header, guest).rooms
  let steps = 0
  let other: number | undefined
  guest.beforeStep = () => {
    if (steps++ === at) other = rooms.take()
  }
  const own = one.take()
  if (other === undefined) return undefined
  return { own, other, had, rooms, takes, size }
}
test("a thread that takes a room between any two steps of another one gets one of its own, and no page is lost", () => {
  for (const free of [0, 1, 2]) {
    let at = 0
    for (let both = bothTake(free, at); both; both = bothTake(free, ++at)) {
      const { own, other, had, rooms, takes, size } = both
      expect(new Set(had.concat(own, other)).size).toBe(had.length + 2)
      rooms.give(own)
      rooms.give(other)
      // Each page that was added can be found, so all its rooms are there without one more.
      const pages = size[0]!
      const left = (pages - PAGES) * 2 - had.length
      expect(new Set(had.concat(takes(left))).size).toBe(had.length + left)
      expect([free, at, size[0]]).toEqual([free, at, pages])
    }
    // At least the step that takes the room, and without a free one those that make a page.
    expect(at).toBeGreaterThan(free === 0 ? 4 : 0)
  }
})

test("threads that take and give at the same time never have the same room", async () => {
  const { memory, size, header } = programWith()
  // Two reserved ones are left, so most of the threads need others.
  for (let i = 0; i < StoreNotes.rooms - 2; i++) header.takeRoom()
  const workers = Array.from(
    { length: 4 },
    () => new Worker(new URL("rooms-worker.ts", import.meta.url)),
  )
  const shared = new Int32Array(new SharedArrayBuffer(4))
  const arrived = new Int32Array(new SharedArrayBuffer(4))
  shared[0] = size[0]!
  try {
    const answers = workers.map((worker, i) => {
      const { promise, resolve, reject } = Promise.withResolvers<number>()
      worker.addEventListener("message", ({ data }: MessageEvent<number>) => resolve(data))
      worker.addEventListener("error", ({ message }) => reject(new Error(message)))
      const threads = workers.length
      const order: Order = {
        memory,
        size: shared,
        arrived,
        threads,
        number: i + 1,
        rounds: 20_000,
      }
      worker.postMessage(order)
      return promise
    })
    expect(await Promise.all(answers)).toEqual([0, 0, 0, 0])
    expect(shared[0]).toBeLessThanOrEqual(PAGES + 4)
  } finally {
    for (const worker of workers) worker.terminate()
  }
})
