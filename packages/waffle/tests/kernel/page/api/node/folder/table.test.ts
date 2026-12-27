/** The numbers of the open files in a folder, and the places in a listing: both have to mean the same as long as somebody has them. */
import { expect, test } from "bun:test"
import type { Seen } from "../../../../../../kernel/node/folder/computer.ts"
import { firstAfter, Listings, Place } from "../../../../../../kernel/node/folder/listing.ts"
import { Table, TABLE_BYTES } from "../../../../../../kernel/node/folder/table.ts"

const ROW = 5
const OTHER_ROW = 9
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
test("locks know a file by one number, whatever rows it has, and other files by others", () => {
  const table = new Table(new SharedArrayBuffer(TABLE_BYTES))
  const large = 2n ** 63n
  const openAs = (row: number, ino: bigint, dev = 1n): number => {
    expect(table.takeRow(row)).toBe(true)
    // Its last file is still noted there.
    expect(table.lockOf(table.ticketOf(row))).toBe(0)
    table.set(row, { file: row, seen: { ino, dev } as Seen, isShut: false })
    return table.lockOf(table.ticketOf(row))
  }
  const end = (row: number): void => {
    table.drop(table.ticketOf(row))
    expect(table.leave(row)).toEqual([row])
  }
  const first = openAs(ROW, large + 1n)
  const others = [openAs(1, 1n), openAs(2, large + 1n, 2n), openAs(3, large + 2n)]
  expect(new Set(others.concat(first)).size).toBe(4)
  expect(openAs(OTHER_ROW, large + 1n)).toBe(first)
  const closed = table.ticketOf(ROW)
  end(ROW)
  // One of its rows is left.
  expect(openAs(ROW, large + 1n)).toBe(first)
  // Whoever still asks for the one that is closed must not get the number of what is in its row now.
  expect(table.lockOf(closed)).toBe(0)
  for (const row of [ROW, OTHER_ROW, 1, 2, 3]) end(row)
  expect(openAs(ROW, 5n)).toBe(openAs(OTHER_ROW, 5n))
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
