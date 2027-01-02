import { expect, test } from "bun:test"
import { G } from "../../../kernel/tables/layout.ts"
import { owes } from "../../../kernel/shared-memory/delivery/table.ts"
import { PartRows } from "../../../kernel/tables/part-rows.ts"
import {
  MEMORY_OBJECT_BASE,
  MemoryObject,
  MemoryObjectKind,
  MemoryPart,
} from "../../../kernel/tables/regions.ts"

const [FILE, PART, OTHER] = [1, 2, 3]
const ROWS = 3
/** The first file has the inode that is the number of the other one's row. */
const [INODE, OTHER_INODE] = [OTHER, 9]
const rowOf = (id: number): number => MEMORY_OBJECT_BASE + (id - 1) * MemoryObject.WORDS

test("only a part is of a file, and not a file whose row had a part before", () => {
  const words = new Int32Array(
    new SharedArrayBuffer(rowOf(ROWS + 1) * Int32Array.BYTES_PER_ELEMENT),
  )
  words.set([MemoryObjectKind.File, INODE], rowOf(FILE))
  words.set([MemoryObjectKind.File, OTHER_INODE], rowOf(OTHER))
  words[G.PartHigh] = PART
  words.set([MemoryObjectKind.Part, FILE], rowOf(PART))
  expect([MemoryObject.File, MemoryPart.OfFile]).toEqual([1, 1])
  const rows = new PartRows(words.buffer, { base: 0, inode: 0 })
  expect([FILE, PART, OTHER].map((id) => rows.inodeOf(id))).toEqual([0, INODE, 0])
  expect([FILE, PART].map((id) => rows.isOf(id, OTHER_INODE))).toEqual([false, false])
})

test("a scan for work or mail stops at the last part the kernel has published", () => {
  // No backing beyond the bound. An atomic load there would throw.
  const words = new Int32Array(
    new SharedArrayBuffer(rowOf(PART + 1) * Int32Array.BYTES_PER_ELEMENT),
  )
  const rows = new PartRows(words.buffer, { base: 0, inode: 0 })
  const owner = 0
  const due = () => owes(words, owner, () => false)
  expect(rows.hasAny).toBe(false)
  expect(due()).toBe(false)
  words[G.PartHigh] = PART
  words[rowOf(PART) + MemoryPart.Kind] = MemoryObjectKind.Part
  words[rowOf(PART) + MemoryPart.Known] = 1 << owner
  expect(rows.unmapped()).toEqual([PART])
  expect(due()).toBe(true)
  words[rowOf(PART) + MemoryPart.Kind] = MemoryObjectKind.Free
  expect(rows.hasAny).toBe(false)
  expect(due()).toBe(false)
})
