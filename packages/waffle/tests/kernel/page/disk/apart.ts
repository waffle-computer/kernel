/**
 * Volumes whose two root records lead to different trees, and none of them is whole. The older tree still needs nodes that were joined with
 * others since, and those are written over.
 */
import { expect } from "bun:test"
import type { SystemImage } from "../../../../kernel/late/system-image.ts"
import { Damaged } from "../../../../store/disk/damage.ts"
import { R, readRoots } from "../../../../store/disk/root.ts"
import { SEGMENT } from "../../../../store/disk/space.ts"
import {
  FOURTH,
  isAgreed,
  join,
  leavesOf,
  save,
  SECOND,
  SIZES,
  VALUE,
  type Volume,
  withRoomIn,
  writeTree,
  writtenOver,
} from "../../../store/leaves.ts"
import { MemoryFile } from "../../../store/memory-file.ts"
import { mounted } from "../../../store/mounted.ts"
import { put } from "../../../store/one-value.ts"
import { chosen, PAGE } from "./used-volume.ts"

/** In the top folder. Only the newest record leads to it when saves were lost before that. */
export const LATE = "/late"

export interface Apart {
  readonly file: MemoryFile
  /** Nodes that only the newest tree has. */
  readonly added: readonly number[]
}
const blocksOf = ({ disk }: Volume): number[] => leavesOf(disk).map(({ block }) => block)
const apart = (volume: Volume, givenUp: readonly number[], before: readonly number[]): Apart => ({
  file: givenUp.reduce(writtenOver, new MemoryFile(volume.file)),
  added: blocksOf(volume).filter((block) => block > 0 && !before.includes(block)),
})
/** The older tree lacks one node. The newest one was begun after a loss. */
export function afterLoss(): Apart {
  const { volume, blocks } = withRoomIn(FOURTH)
  const before = blocksOf(volume)
  for (const block of blocks) join(volume, block)
  const { segment, at } = volume.disk.log.place
  for (let i = 0; i < 2; i++) save(volume.store)
  const file = new MemoryFile(volume.file)
  file.data[segment * SEGMENT + at + 40]! ^= 1
  const next: Volume = { ...volume, file, ...mounted(file, SIZES) }
  put(next.store, LATE, VALUE)
  expect([next.store.sync(), isAgreed(next)]).toEqual([0, false])
  return apart(next, blocks, before)
}
/** The older tree lacks two nodes, and no commit is missing. */
export function withoutLoss(): Apart {
  const { volume, blocks } = withRoomIn(SECOND, FOURTH)
  const before = blocksOf(volume)
  for (const block of blocks.toReversed()) join(volume, block)
  put(volume.store, LATE, VALUE)
  expect(volume.store.sync()).toBe(0)
  writeTree(volume)
  return apart(volume, blocks, before)
}
export const TREES_APART = [
  ["after a loss, with one node given up since", afterLoss],
  ["without a loss, with two nodes given up since", withoutLoss],
] as const

/** One of the two records alone. */
export function only(from: MemoryFile, isNewest: boolean): MemoryFile {
  const file = new MemoryFile(from)
  const newest = readRoots(file)[0]![R.GENERATION]! & 1
  const other = isNewest ? 1 - newest : newest
  file.data.fill(0, other * PAGE, (other + 1) * PAGE)
  return file
}
/** The first of the nodes without which the newest tree can't be opened for a start. */
export async function neededIn({ file, added }: Apart, image: SystemImage): Promise<number> {
  for (const block of added) {
    const alone = only(writtenOver(new MemoryFile(file), block), true)
    const error = await chosen(alone, image).then(
      () => undefined,
      (error: unknown) => error,
    )
    if (error instanceof Damaged) return block
  }
  throw new Error("a start needs none of these nodes")
}
