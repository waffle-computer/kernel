/**
 * Volumes whose two root records lead to different trees, places in them that a test can hurt, and by which record a start goes then.
 * For the table above `open` in `store/disk/volume.ts`.
 */
import { expect } from "bun:test"
import { VolumeError } from "../../store/disk/damage.ts"
import { Unreadable } from "../../store/disk/disk-file.ts"
import type { SharedDisk } from "../../store/disk/disk.ts"
import type { Emptied } from "../../store/disk/emptied.ts"
import { Item } from "../../store/disk/items.ts"
import { R, readRoots } from "../../store/disk/root.ts"
import type { Needs } from "../../store/disk/volume.ts"
import { PAGE } from "../../kernel/tables/store.ts"
import {
  filled,
  FOURTH,
  isAgreed,
  join,
  leavesOf,
  lostOne,
  makeRoomIn,
  save,
  SECOND,
  SIZES,
  toldByNewest,
  type Volume,
  within,
  writeTree,
  writtenOver,
} from "./leaves.ts"
import { MemoryFile } from "./memory-file.ts"
import { mounted } from "./mounted.ts"

export const Way = {
  OLDER: "goes by the older record",
  NEWEST: "goes by the newest record",
  AGAIN: "looks again",
  DAMAGED: "calls the volume damaged",
} as const
export type Way = (typeof Way)[keyof typeof Way]

/** The device doesn't give some blocks. */
export class PartlyRead extends MemoryFile {
  readonly unread = new Set<number>()
  override read(into: Uint8Array, options: { at: number }): number {
    for (
      let block = Math.floor(options.at / PAGE);
      block * PAGE < options.at + into.length;
      block++
    )
      if (this.unread.has(block)) throw new DOMException("the device fails", "UnknownError")
    return super.read(into, options)
  }
}

/**
 * Two nodes that only the older tree has, because they are joined in the newest one: one with the first node, which has the top folder,
 * and one with "new". One node is the same in both trees.
 */
export type Place =
  | "older record"
  | "newest record"
  | "older top"
  | "older map"
  | "newest top"
  | "newest map"
  | "given up"
  | "given up 2"
  | "first"
  | "new"
  | "new 2"
  | "shared"
export interface Made {
  readonly file: MemoryFile
  readonly at: Readonly<Record<Place, number>>
  readonly hasGap: boolean
  /** The older tree has all commits too. */
  readonly hasAll: boolean
  /** A file that the older tree has in "given up", and the newest one in "new". */
  readonly wanted: number
}
/** Two nodes will be joined. `file` is one of the second one, and `before` are the nodes of the older tree. */
export function withRoom(emptied?: Emptied) {
  const { volume, blocks } = makeRoomIn(filled(emptied), [SECOND, FOURTH])
  const [second, fourth] = blocks as [number, number]
  const before = new Set(leavesOf(volume.disk).map(({ block }) => block))
  return { volume, second, fourth, before, file: within(volume, FOURTH)[0]! }
}
type Room = ReturnType<typeof withRoom>
function joinBoth({ volume, second, fourth }: Room): void {
  join(volume, fourth)
  join(volume, second)
}
function placesIn({ volume, second, fourth, before, file }: Room, now: Volume): Made["at"] {
  const [newest, older] = readRoots(now.file) as [Int32Array, Int32Array]
  const leaves = leavesOf(now.disk)
  const isShared = ({ block }: { readonly block: number }): boolean => before.has(block)
  const [first] = leaves
  const joined = leaves.find(({ files }) => files.includes(file))!
  const at = {
    "older record": older[R.GENERATION]! & 1,
    "newest record": newest[R.GENERATION]! & 1,
    "older top": older[R.TREE]!,
    "older map": older[R.MAP]!,
    "newest top": newest[R.TREE]!,
    "newest map": newest[R.MAP]!,
    "given up": fourth,
    "given up 2": second,
    first: first!.block,
    new: joined.block,
    "new 2": leaves.find((leaf) => !isShared(leaf) && leaf !== first && leaf !== joined)!.block,
    shared: leaves.find((leaf) => isShared(leaf) && volume.paths.has(leaf.files[0]!))!.block,
  }
  expect(new Set(Object.values(at)).size).toBe(Object.keys(at).length)
  expect([first!, joined].some(isShared)).toBe(false)
  return at
}
/** The newest tree has joined two nodes. `after` goes on with the volume before anything is looked at. */
function withJoined(
  emptied?: Emptied,
  after: (volume: Volume) => MemoryFile = ({ file }) => file,
): Made {
  const room = withRoom(emptied)
  joinBoth(room)
  writeTree(room.volume)
  const now = { ...room.volume, file: after(room.volume) }
  expect(isAgreed(now)).toBe(false)
  return { file: now.file, at: placesIn(room, now), hasGap: false, hasAll: true, wanted: room.file }
}
/** Both ways lead to the same gap. */
const withGap = (emptied?: Emptied): Made => ({
  ...withJoined(emptied, lostOne),
  hasGap: true,
})
/** The next commit is lost. After that a new log was begun, with a new tree, and only the newest record leads there. */
export function goOnAfterGap(volume: Volume): Volume {
  const file = lostOne(volume)
  const next = { ...volume, file, ...mounted(file, SIZES) }
  expect(next.disk.loss).toBeDefined()
  save(next.store)
  expect(isAgreed(next)).toBe(false)
  return next
}
function pastGap(emptied?: Emptied): Made {
  const room = withRoom(emptied)
  joinBoth(room)
  const now = goOnAfterGap(room.volume)
  return { file: now.file, at: placesIn(room, now), hasGap: true, hasAll: false, wanted: room.file }
}
/** Only the newest record tells of the gap. */
function toldOnce(emptied?: Emptied): Made {
  const room = withRoom(emptied)
  joinBoth(room)
  const file = toldByNewest(room.volume)
  const at = placesIn(room, { ...room.volume, file })
  // Both trees reach the same commit. Only the newer record says that a later save is missing.
  return { file, at, hasGap: true, hasAll: true, wanted: room.file }
}
/** The four states of a volume. Whoever makes one has chosen its core. For `emptied` see `filled`: it is in the node that is "shared". */
export const STATES = {
  "two joined nodes": withJoined,
  "two joined nodes, and a gap after both trees": withGap,
  "two joined nodes, and a gap only on the older way": pastGap,
  "two joined nodes, and a gap that only the newest record tells of": toldOnce,
}
export type State = keyof typeof STATES
export const [JOINED, GAP, PAST, TOLD] = Object.keys(STATES) as [State, State, State, State]

/** The same volume with some places written over, and others that the device doesn't give now. */
export function hurt(
  { file, at }: Made,
  damaged: readonly Place[],
  unread: readonly Place[],
): PartlyRead {
  const now = new PartlyRead(file)
  for (const place of damaged) writtenOver(now, at[place])
  for (const place of unread) now.unread.add(at[place])
  return now
}
/** Whoever opens the volume can't do without the file that is `wanted`. */
export const needsFile =
  ({ wanted }: Made): Needs =>
  (index) => {
    index.tree.find(wanted, Item.INODE, 0)
    return []
  }

interface Opened {
  readonly way: Way
  /** Undefined when it doesn't open. */
  readonly disk?: SharedDisk
}
export function opened(file: MemoryFile, emptied?: Emptied, needs?: Needs): Opened {
  // A copy gives every block.
  const [newest] = readRoots(new MemoryFile(file)) as [Int32Array]
  try {
    const { disk } = mounted(file, SIZES, emptied, needs)
    const tree = disk.volume.root.words[R.TREE]
    return { way: tree === newest[R.TREE] ? Way.NEWEST : Way.OLDER, disk }
  } catch (error) {
    if (error instanceof Unreadable) return { way: Way.AGAIN }
    if (error instanceof VolumeError) return { way: Way.DAMAGED }
    throw error
  }
}
/** The way that a start goes. It tells of a loss when there is one. */
export function wayOf(file: MemoryFile, hasGap: boolean, emptied?: Emptied, needs?: Needs): Way {
  const { way, disk } = opened(file, emptied, needs)
  // When a record can't be read, the page hears that something may be missing.
  if (disk && readRoots(file).length === 1) expect(disk.volume.doubt).toBeDefined()
  else if (disk) expect(disk.loss !== undefined).toBe(hasGap)
  return way
}
