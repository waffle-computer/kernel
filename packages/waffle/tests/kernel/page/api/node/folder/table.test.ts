/** The numbers of the open files in a folder, and the places in a listing: both have to mean the same as long as somebody has them. */
import { expect, spyOn, test } from "bun:test"
import type { Seen } from "../../../../../../kernel/node/folder/computer.ts"
import { firstAfter, Listings, Place } from "../../../../../../kernel/node/folder/listing.ts"
import {
  NO_NUMBER,
  NUMBERS,
  Table,
  TABLE_BYTES,
} from "../../../../../../kernel/node/folder/table.ts"

const ROW = 5
const OTHER_ROW = 9
/** What `take` answers when none is free. */
const NO_ROW = -1
const THREAD = 1
/** A file that is open all the time. No other one here has this number on the computer. */
const STAYS = 2n ** 40n
/** So many rows a thread still looks at while it sorts, before it is stopped. */
const SOME = 100
/** More than there are lists of numbers, so some always get into the same one. */
const MANY = 4200
/** Where the two halves of the number begin that the computer gives a file. */
const HALVES = [0n, 32n]
const NAMES = 1000
/** So many a program reads at a time. */
const PIECE = 7

test("a number of an open file is never that of a later one in the same row", () => {
  const table = new Table(new SharedArrayBuffer(TABLE_BYTES))
  table.takeRow(ROW)
  const before = table.ticketOf(ROW)
  table.drop(before)
  table.leave(ROW)
  expect(table.takeRow(ROW)).toBe(true)
  expect(table.enter(before)).toBe(-1)
  expect(table.enter(table.ticketOf(ROW))).toBe(ROW)
})
test("a thread that is late to say that it closes a file says nothing about the next one in the same row", () => {
  const table = new Table(new SharedArrayBuffer(TABLE_BYTES))
  const open = (): void => {
    table.takeRow(ROW)
    table.set(ROW, { file: ROW, seen: { ino: 1n, dev: 1n } as Seen, isShut: false })
    table.leave(ROW)
  }
  open()
  const ticket = table.ticketOf(ROW)
  const exchange = Atomics.compareExchange.bind(Atomics) as (...given: unknown[]) => never
  const spy = spyOn(Atomics, "compareExchange").mockImplementationOnce((...given: unknown[]) => {
    // Others close it at this moment, and open another one.
    table.drop(ticket)
    open()
    return exchange(...given)
  })
  table.dropLater(ticket, THREAD)
  expect(spy).toHaveBeenCalled()
  spy.mockRestore()
  expect(table.leftBy(THREAD, [])).toEqual([])
  expect(table.enter(table.ticketOf(ROW))).toBe(ROW)
})
/** What a thread does that opens a file. Answers the number of the file. */
function openAs(table: Table, row: number, ino: bigint, dev = 1n): number {
  // The last file in this row had one too.
  expect(table.numberOf(row)).toBe(NO_NUMBER)
  const seen = { ino, dev } as Seen
  table.set(row, { file: row, seen, isShut: false })
  table.giveNumber(row, seen, THREAD)
  return table.numberOf(row)
}
function end(table: Table, row: number): void {
  table.drop(table.ticketOf(row))
  expect(table.leave(row)).toEqual([row])
}
test("locks know a file by one number, whatever rows it has, and other files by others", () => {
  const table = new Table(new SharedArrayBuffer(TABLE_BYTES))
  const large = 2n ** 63n
  const open = (row: number, ino: bigint, dev?: bigint): number => {
    expect(table.takeRow(row)).toBe(true)
    return openAs(table, row, ino, dev)
  }
  const first = open(ROW, large + 1n)
  const others = [open(1, 1n), open(2, large + 1n, 2n), open(3, large + 2n)]
  // The same with another half of the number that the computer gives it.
  others.push(open(4, 1n + 2n ** 32n))
  expect(new Set(others.concat(first)).size).toBe(5)
  expect(others).not.toContain(NO_NUMBER)
  expect(open(OTHER_ROW, large + 1n)).toBe(first)
  end(table, ROW)
  // One of its rows is left.
  expect(open(ROW, large + 1n)).toBe(first)
  for (const row of [ROW, OTHER_ROW, 1, 2, 3, 4]) end(table, row)
  expect(open(ROW, 5n)).toBe(open(OTHER_ROW, 5n))
})
test.each(HALVES)(
  "files that differ from bit %d of what the computer calls them never share a number",
  (half) => {
    const table = new Table(new SharedArrayBuffer(TABLE_BYTES))
    const numbers = Array.from({ length: MANY }, (_, i) =>
      openAs(table, table.take(THREAD), BigInt(i + 1) << half),
    )
    expect(new Set(numbers).size).toBe(MANY)
  },
)
/** Opens another file in every row that is free, the first of them as `from`. Answers the rows with their numbers. */
function fill(table: Table, from: number): ReadonlyMap<number, number> {
  const numbers = new Map<number, number>()
  for (let row = table.take(THREAD); row !== NO_ROW; row = table.take(THREAD))
    numbers.set(row, openAs(table, row, BigInt(from + numbers.size)))
  return numbers
}
test("whoever has a row finds a number, also when all numbers have been used", () => {
  const table = new Table(new SharedArrayBuffer(TABLE_BYTES))
  table.takeRow(ROW)
  const stays = openAs(table, ROW, STAYS)
  let used = 0
  while (used < 3 * NUMBERS) {
    const numbers = fill(table, used)
    const given = new Set(numbers.values())
    expect([given.size, given.has(stays), given.has(NO_NUMBER)]).toEqual([
      numbers.size,
      false,
      false,
    ])
    expect(Math.max(...given)).toBeLessThanOrEqual(NUMBERS)
    used += numbers.size
    for (const row of numbers.keys()) end(table, row)
  }
  expect(openAs(table, table.take(THREAD), STAYS)).toBe(stays)
})
/** A thread that is stopped by force while it finds out which numbers are used. Nothing of it runs after that. */
class Stopped extends Table {
  looks = Infinity
  private hasTurn = false
  override numberOf(row: number): number {
    if (this.hasTurn && this.looks-- <= 0) throw new Error("stopped by force")
    return super.numberOf(row)
  }
  protected override takeTurn(turn: number, thread: number): void {
    super.takeTurn(turn, thread)
    this.hasTurn = true
  }
  protected override giveTurn(turn: number): void {
    if (this.looks < 0) return
    this.hasTurn = false
    super.giveTurn(turn)
  }
}
test("a thread that is stopped while it sorts the numbers leaves them to the next one", () => {
  const table = new Stopped(new SharedArrayBuffer(TABLE_BYTES))
  table.takeRow(ROW)
  const stays = openAs(table, ROW, STAYS)
  let used = 0
  // As long as one more round needs no sorting.
  for (let numbers = fill(table, used); ; numbers = fill(table, used)) {
    used += numbers.size
    for (const row of numbers.keys()) end(table, row)
    if (used + numbers.size > NUMBERS) break
  }
  table.looks = SOME
  expect(() => fill(table, used)).toThrow("stopped by force")
  const next = new Table(table.buffer)
  // Its turn is given back too, or the next one would wait for ever.
  next.leftBy(THREAD, [])
  // The first thing that anybody asks for is a file that is open already.
  expect(openAs(next, next.take(THREAD), STAYS)).toBe(stays)
  const numbers = fill(next, used)
  const given = new Set(numbers.values())
  expect([given.size, given.has(stays)]).toEqual([numbers.size, false])
  expect(next.numberOf(ROW)).toBe(stays)
})
test("a name that stays is told once, whoever goes on with the listing and whatever comes and goes", () => {
  const stay = Array.from({ length: NAMES }, (_, i) => `stays${i}`)
  let place: number = Place.ABOVE
  const told: string[] = []
  for (let round = 0; told.length < NAMES * 4; round++) {
    // Each time as another thread would read it, which has not seen it before.
    const others = Array.from({ length: NAMES }, (_, i) => `other${round * NAMES + i}`)
    const listing = new Listings().of(0, place, () => others.concat(stay))
    if (typeof listing === "number") throw new Error(`no listing: ${listing}`)
    const from = firstAfter(listing, place)
    if (from === listing.names.length) break
    told.push(...listing.names.slice(from, from + PIECE))
    place = listing.places[Math.min(from + PIECE, listing.places.length) - 1]!
  }
  expect(told.filter((name) => name.startsWith("stays")).toSorted()).toEqual(stay.toSorted())
})
