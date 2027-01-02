import { expect, test } from "bun:test"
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
  words.set([MemoryObjectKind.Part, FILE], rowOf(PART))
  expect([MemoryObject.File, MemoryPart.OfFile]).toEqual([1, 1])
  const rows = new PartRows(words.buffer, { base: 0, inode: 0 })
  expect([FILE, PART, OTHER].map((id) => rows.inodeOf(id))).toEqual([0, INODE, 0])
  expect([FILE, PART].map((id) => rows.isOf(id, OTHER_INODE))).toEqual([false, false])
})
