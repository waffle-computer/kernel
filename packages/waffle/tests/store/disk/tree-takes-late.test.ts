import { expect, test } from "bun:test"
import { NotWritten, SEGMENT, SEGMENT_BLOCKS, Space } from "../../../store/disk/space.ts"
import { MemoryFile } from "../memory-file.ts"

/** Blocks given up since a tree began still count as in use in its map. On a full volume it may take none of them either. */

const MIB = 8
/** A log in two segments, two empty ones, and in all others only every `apart`th block in use, or all of them. */
function fullSpace(apart: number): Space {
  const file = new MemoryFile()
  file.limit = MIB * SEGMENT
  const space = new Space(file)
  space.ensure(MIB * SEGMENT_BLOCKS)
  for (let block = 1; block < (MIB - 4) * SEGMENT_BLOCKS; block += apart)
    if (!space.isUsed(block)) space.mark(block, 1)
  space.takeSegment()
  space.takeSegment()
  expect(space.empty).toBe(2)
  return space
}

test("a tree takes no single block that was given up since it began", () => {
  const space = fullSpace(2)
  space.beginTree()
  const given = new Set<number>()
  for (let block = 3; block < 60; block += 2) {
    space.release(block)
    given.add(block)
  }
  for (let i = 0; i < 200; i++) {
    const { block, count } = space.takeForTree(i % 2 === 0 ? 1 : 16)
    for (let taken = block; taken < block + count; taken++) expect(given).not.toContain(taken)
  }
})

test("a tree takes no segment that became empty since it began", () => {
  const space = fullSpace(1)
  space.beginTree()
  for (let block = SEGMENT_BLOCKS; block < 2 * SEGMENT_BLOCKS; block++) space.release(block)
  expect(space.empty).toBe(3)
  const takeAll = (): void => {
    for (;;)
      expect(Math.floor(space.takeForTree(SEGMENT_BLOCKS).block / SEGMENT_BLOCKS)).not.toBe(1)
  }
  expect(takeAll).toThrow(NotWritten)
})
