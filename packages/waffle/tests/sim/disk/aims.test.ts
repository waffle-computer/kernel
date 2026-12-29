import { expect, test } from "bun:test"
import { R } from "../../../store/disk/root.ts"
import { Aim, AimCounts, Aims } from "./aims.ts"
import { IoCall } from "./device.ts"
import { Medium } from "./medium.ts"
import { BLOCK, ROOT_BYTES } from "./whole-roots.ts"

const LOG_SEGMENT = 256 * BLOCK
const bytesOf = (length: number, words: Readonly<Record<number, number>>): Uint8Array => {
  const all = new Int32Array(length / 4)
  for (const [at, word] of Object.entries(words)) all[Number(at)] = word
  return new Uint8Array(all.buffer)
}
const NODE = bytesOf(BLOCK, { 0: 0x4544_4f4e, 9: 7 })
const SPACE_MAP = bytesOf(BLOCK, { 0: 0x2050_414d, 9: 7 })
const PIECE = bytesOf(BLOCK, { 0: 5, 1: 0x4b4e_4843, 3: 1 })
const ROOM_MARK = bytesOf(BLOCK, { 0: 0x1f7a_d5ee, 1: 0x5e6a_51de })
/** Of no kind that the format has. */
const STRANGE = bytesOf(BLOCK, { 0: 0x1234_5678, 9: 7 })
const contents = (stamp: number, blocks = 1): Uint8Array =>
  new Uint8Array(Int32Array.from({ length: (blocks * BLOCK) / 4 }, (_, i) => stamp ^ i).buffer)
const record = (words: Readonly<Record<number, number>>, length = ROOT_BYTES): Uint8Array =>
  bytesOf(length, { 0: 0x6666_6157, 1: 0x5346_656c, [R.OWNER]: 3, ...words })

function begun(): { readonly medium: Medium; readonly aims: Aims } {
  const medium = new Medium()
  medium.resize(2 * LOG_SEGMENT)
  return { medium, aims: new Aims(medium) }
}

test("a block says what it is, and one that nobody knows has no kind", () => {
  const { aims } = begun()
  expect(aims.ofWrite(NODE, 5 * BLOCK)).toEqual([Aim.NODE])
  expect(aims.ofWrite(SPACE_MAP, 5 * BLOCK)).toEqual([Aim.SPACE_MAP])
  expect(aims.ofWrite(PIECE, LOG_SEGMENT)).toEqual([Aim.LOG])
  expect(aims.ofWrite(STRANGE, 5 * BLOCK)).toBeUndefined()
  // One stranger among blocks that are known is enough.
  expect(aims.ofWrite(Buffer.concat([NODE, STRANGE]), 5 * BLOCK)).toBeUndefined()
  expect(aims.ofWrite(Buffer.concat([NODE, SPACE_MAP]), 5 * BLOCK)).toBeUndefined()
})

test("contents have the pattern of what programs write, up to the end of a file", () => {
  const { aims } = begun()
  expect(aims.ofWrite(contents(0x1000_0000, 3), 5 * BLOCK)).toEqual([Aim.CONTENTS])
  const short = contents(0x1000_0000).fill(0, 100)
  expect(aims.ofWrite(short, 5 * BLOCK)).toEqual([Aim.CONTENTS])
  const changed = contents(0x1000_0000)
  changed[2000]! ^= 1
  expect(aims.ofWrite(changed, 5 * BLOCK)).toBeUndefined()
})

test("several writes can have gone into one page, also from its middle on", () => {
  const { aims } = begun()
  const page = contents(0x1000_0000)
  page.set(contents(0x2000_0000).subarray(0, 100), 100)
  expect(aims.ofWrite(page, 5 * BLOCK)).toEqual([Aim.CONTENTS])
  page.set(contents(0x3000_0000).subarray(0, BLOCK - 200), 200)
  expect(aims.ofWrite(page, 5 * BLOCK)).toEqual([Aim.CONTENTS])
  // So few words are left of no request.
  page.set(contents(0x4000_0000).subarray(0, 8), 40)
  expect(aims.ofWrite(page, 5 * BLOCK)).toBeUndefined()
})

test("the same bytes in the same place are a repeat", () => {
  const { medium, aims } = begun()
  medium.write(PIECE, LOG_SEGMENT)
  medium.write(contents(7), 5 * BLOCK)
  expect(aims.ofWrite(PIECE, LOG_SEGMENT)).toEqual([Aim.LOG_AGAIN])
  expect(aims.ofWrite(PIECE, LOG_SEGMENT + BLOCK)).toEqual([Aim.LOG])
  expect(aims.ofWrite(contents(7), 5 * BLOCK)).toEqual([Aim.CONTENTS_AGAIN])
})

test("zeros empty the place for the next group, or only take room", () => {
  const { medium, aims } = begun()
  const zeros = (blocks: number): Uint8Array => new Uint8Array(blocks * BLOCK)
  medium.write(PIECE, LOG_SEGMENT + BLOCK)
  expect(aims.ofWrite(zeros(1), LOG_SEGMENT + BLOCK)).toEqual([Aim.WIPE])
  expect(aims.ofWrite(zeros(1), LOG_SEGMENT + 2 * BLOCK)).toEqual([Aim.ROOM])
  expect(aims.ofWrite(zeros(8), LOG_SEGMENT + BLOCK)).toEqual([Aim.ROOM])
  expect(aims.ofWrite(ROOM_MARK, LOG_SEGMENT - BLOCK)).toEqual([Aim.ROOM_MARK])
  medium.write(ROOM_MARK, LOG_SEGMENT - BLOCK)
  expect(aims.ofRead(BLOCK, LOG_SEGMENT - BLOCK)).toEqual([Aim.ROOM_MARK])
})

test("a root record says what is new in it", () => {
  const { medium, aims } = begun()
  const first = record({ [R.GENERATION]: 1 })
  expect(aims.ofWrite(first, BLOCK)).toEqual([Aim.FIRST_RECORD])
  medium.write(first, BLOCK)
  expect(aims.ofWrite(first, BLOCK)).toEqual([Aim.RECORD_AGAIN])
  const next = { [R.GENERATION]: 2, [R.LOG_GROUP]: 4 }
  expect(aims.ofWrite(record(next), 0)).toEqual([Aim.PLAIN_RECORD])
  expect(aims.ofWrite(record({ ...next, [R.OWNER]: 9 }), 0)).toEqual([Aim.MARK])
  expect(aims.ofWrite(record({ ...next, [R.OWNER]: 9, [R.TREE]: 9 }), 0)).toEqual([
    Aim.MARK,
    Aim.TREE_RECORD,
  ])
  // A new volume in the same file.
  expect(aims.ofWrite(record({ ...next, [R.VOLUME]: 8 }), 0)).toEqual([Aim.FIRST_RECORD])
  // A word that has no meaning yet.
  expect(aims.ofWrite(record({ ...next, [R.SUM - 1]: 1 }), 0)).toBeUndefined()
  medium.write(record(next), 0)
  expect(aims.ofRead(ROOT_BYTES, 0)).toEqual([Aim.NEWEST_RECORD])
  expect(aims.ofRead(ROOT_BYTES, BLOCK)).toEqual([Aim.OLDER_RECORD])
})

test("a root record can come as a whole block, and nothing else as long belongs there", () => {
  const { medium, aims } = begun()
  const words = { [R.GENERATION]: 1 }
  const block = record(words, BLOCK)
  expect(aims.ofWrite(block, BLOCK)).toEqual([Aim.FIRST_RECORD])
  medium.write(block, BLOCK)
  expect(medium.mustHaveRoot).toBe(true)
  expect(aims.ofRead(ROOT_BYTES, BLOCK)).toEqual([Aim.NEWEST_RECORD])
  expect(aims.ofWrite(record(words), BLOCK)).toEqual([Aim.RECORD_AGAIN])
  // The next one is compared with it.
  const next = { [R.GENERATION]: 2, [R.OWNER]: 9 }
  expect(aims.ofWrite(record(next, BLOCK), 0)).toEqual([Aim.MARK])
  const strangers = [
    new Uint8Array(BLOCK),
    contents(7),
    NODE,
    record({ ...next, [ROOT_BYTES / 4]: 1 }, BLOCK),
    record(next, 2 * BLOCK),
  ]
  for (const stranger of strangers) expect(aims.ofWrite(stranger, 0)).toBeUndefined()
})

test("a new owner that goes back to the older record's tree has none of its own", () => {
  const { medium, aims } = begun()
  const older = { [R.GENERATION]: 5, [R.TREE]: 0 }
  const newest = { [R.GENERATION]: 6, [R.TREE]: 9, [R.TREE_SUM]: 4 }
  medium.write(record(older), BLOCK)
  expect(aims.ofWrite(record(newest), 0)).toEqual([Aim.TREE_RECORD])
  medium.write(record(newest), 0)
  const next = { [R.GENERATION]: 7, [R.OWNER]: 8 }
  expect(aims.ofWrite(record({ ...older, ...next }), BLOCK)).toEqual([Aim.MARK])
  // It goes on with the newest one, and then it makes a tree.
  expect(aims.ofWrite(record({ ...newest, ...next }), BLOCK)).toEqual([Aim.MARK])
  expect(aims.ofWrite(record({ ...next, [R.TREE]: 7 }), BLOCK)).toEqual([Aim.MARK, Aim.TREE_RECORD])
})

test("calls are counted by what they are about, also from another one on", () => {
  const counts = new AimCounts()
  const [write, flush] = [IoCall.WRITE, IoCall.FLUSH]
  const range = { at: 5 * BLOCK, length: 2 * BLOCK }
  const again = { call: write, what: Aim.RECORD_AGAIN }
  const afterNode = { ...again, nth: 0, since: { call: flush, what: Aim.NODE } }
  counts.count(write, [Aim.RECORD_AGAIN], range)
  expect(counts.isAt({ ...again, nth: 0 })).toBe(true)
  expect(counts.isAt(afterNode)).toBe(false)
  counts.wrote([Aim.NODE])
  counts.wrote([Aim.SPACE_MAP])
  const brought = counts.flushed()
  expect(brought).toEqual([Aim.NODE, Aim.SPACE_MAP])
  expect(counts.flushed()).toEqual([])
  counts.count(flush, brought, range)
  expect(counts.isAt({ call: flush, what: Aim.SPACE_MAP, nth: 0 })).toBe(true)
  counts.count(write, [Aim.RECORD_AGAIN], range)
  expect(counts.isAt({ ...again, nth: 1 })).toBe(true)
  expect(counts.isAt(afterNode)).toBe(true)
  expect(counts.isAt({ ...afterNode, block: 6 })).toBe(true)
  expect(counts.isAt({ ...afterNode, block: 7 })).toBe(false)
})
