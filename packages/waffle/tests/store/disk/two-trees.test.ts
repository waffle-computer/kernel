import { afterAll, expect, test } from "bun:test"
import { PAGE, ROOT_INO } from "../../kernel/core.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { VolumeError } from "../../../store/disk/damage.ts"
import { Unreadable } from "../../../store/disk/disk-file.ts"
import type { Emptied } from "../../../store/disk/emptied.ts"
import { Item } from "../../../store/disk/items.ts"
import { R, readRoots } from "../../../store/disk/root.ts"
import { SEGMENT } from "../../../store/disk/space.ts"
import type { Needs } from "../../../store/disk/volume.ts"
import {
  FOURTH,
  isAgreed,
  join,
  leavesOf,
  save,
  SECOND,
  settle,
  SIZES,
  toldByNewest,
  type Volume,
  withRoomIn,
  within,
  writeTree,
  writtenOver,
} from "../leaves.ts"
import { MemoryFile } from "../memory-file.ts"
import { mounted } from "../mounted.ts"

await chooseForFile(afterAll)

/** Each line of the table above `open` in `store/disk/volume.ts`: two root records, two trees, and what a start does. */

const Way = {
  OLDER: "goes by the older record",
  NEWEST: "goes by the newest record",
  AGAIN: "looks again",
  DAMAGED: "calls the volume damaged",
} as const
type Way = (typeof Way)[keyof typeof Way]

/** The device doesn't give some blocks. */
class PartlyRead extends MemoryFile {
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
type Place =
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
interface Made {
  readonly file: MemoryFile
  readonly at: Readonly<Record<Place, number>>
  readonly hasGap: boolean
  /** A file that the older tree has in "given up", and the newest one in "new". */
  readonly wanted: number
}
/** Two nodes will be joined. `file` is one of the second one, and `before` are the nodes of the older tree. */
function withRoom() {
  const { volume, blocks } = withRoomIn(SECOND, FOURTH)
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
function withJoined(after: (volume: Volume) => MemoryFile = ({ file }) => file): Made {
  const room = withRoom()
  joinBoth(room)
  writeTree(room.volume)
  const now = { ...room.volume, file: after(room.volume) }
  expect(isAgreed(now)).toBe(false)
  return { file: now.file, at: placesIn(room, now), hasGap: false, wanted: room.file }
}
/** The disk without the next commit, but with the one after it. */
function withoutNext({ disk, file, store }: Volume): MemoryFile {
  const { segment, at } = disk.log.place
  save(store)
  save(store)
  const left = new MemoryFile(file)
  left.data[segment * SEGMENT + at + 40]! ^= 1
  return left
}
/** Both ways lead to the same gap. */
const withGap = (): Made => ({ ...withJoined(withoutNext), hasGap: true })
/** The next commit is lost. After that a new log was begun, with a new tree, and only the newest record leads there. */
function goOnAfterGap(volume: Volume): Volume {
  const file = withoutNext(volume)
  const next = { ...volume, file, ...mounted(file, SIZES) }
  expect(next.disk.loss).toBeDefined()
  save(next.store)
  expect(isAgreed(next)).toBe(false)
  return next
}
function pastGap(): Made {
  const room = withRoom()
  joinBoth(room)
  const now = goOnAfterGap(room.volume)
  return { file: now.file, at: placesIn(room, now), hasGap: true, wanted: room.file }
}
/** Only the newest record tells of the gap. */
function toldOnce(): Made {
  const room = withRoom()
  joinBoth(room)
  const file = toldByNewest(room.volume)
  const at = placesIn(room, { ...room.volume, file })
  return { file, at, hasGap: true, wanted: room.file }
}
const STATES = {
  "two joined nodes": withJoined(),
  "two joined nodes, and a gap after both trees": withGap(),
  "two joined nodes, and a gap only on the older way": pastGap(),
  "two joined nodes, and a gap that only the newest record tells of": toldOnce(),
}
type State = keyof typeof STATES
const [JOINED, GAP, PAST, TOLD] = Object.keys(STATES) as [State, State, State, State]

interface Row {
  readonly state: State
  readonly damaged?: readonly Place[]
  readonly unread?: readonly Place[]
  /** Whoever opens the volume can't do without the file that is `wanted`. */
  readonly isWanted?: true
  readonly way: Way
}
const { OLDER, NEWEST, AGAIN, DAMAGED } = Way
const ROWS: Record<string, readonly Row[]> = {
  "the older way has all commits and nodes": [
    { state: JOINED, way: OLDER },
    { state: JOINED, damaged: ["newest top"], way: OLDER },
    { state: JOINED, unread: ["newest top"], way: OLDER },
    { state: JOINED, unread: ["newest map"], way: OLDER },
    { state: JOINED, damaged: ["shared"], way: OLDER },
    { state: JOINED, unread: ["shared", "new"], way: OLDER },
  ],
  "the older way is damaged, the newest one opens": [
    { state: JOINED, damaged: ["older top"], way: NEWEST },
    { state: JOINED, damaged: ["older map"], way: NEWEST },
    { state: JOINED, damaged: ["older top", "shared", "new"], way: NEWEST },
    { state: JOINED, damaged: ["older top"], unread: ["new"], way: NEWEST },
    { state: PAST, damaged: ["older top"], way: NEWEST },
    { state: TOLD, damaged: ["older top"], way: NEWEST },
  ],
  "the older way is damaged, the newest one can't be read": [
    { state: JOINED, damaged: ["older top"], unread: ["newest top"], way: AGAIN },
    { state: JOINED, damaged: ["older top"], unread: ["first"], way: AGAIN },
    { state: PAST, damaged: ["older map"], unread: ["newest map"], way: AGAIN },
  ],
  "both ways are damaged": [
    { state: JOINED, damaged: ["older top", "newest top"], way: DAMAGED },
    { state: GAP, damaged: ["older map", "newest top"], way: DAMAGED },
    { state: JOINED, damaged: ["older top", "first"], way: DAMAGED },
  ],
  "the older way can't be read, the newest one opens without damage": [
    { state: JOINED, unread: ["older top"], way: NEWEST },
    { state: JOINED, unread: ["older map", "new"], way: NEWEST },
    { state: GAP, unread: ["older top"], way: NEWEST },
    { state: PAST, unread: ["older top", "shared"], way: NEWEST },
  ],
  "the older way can't be read, and the newest one is no better": [
    { state: JOINED, unread: ["older top"], damaged: ["shared"], way: AGAIN },
    { state: JOINED, unread: ["older top"], damaged: ["newest top"], way: AGAIN },
    { state: JOINED, unread: ["older top", "newest map"], way: AGAIN },
    { state: PAST, unread: ["older map"], damaged: ["new"], way: AGAIN },
  ],
  "the older way lacks something, the newest one is damaged": [
    { state: JOINED, damaged: ["given up", "newest top"], way: OLDER },
    { state: JOINED, unread: ["given up"], damaged: ["newest map"], way: OLDER },
    { state: GAP, damaged: ["newest top"], way: OLDER },
    { state: PAST, damaged: ["newest map"], way: OLDER },
    { state: TOLD, damaged: ["newest top"], way: OLDER },
    { state: PAST, damaged: ["given up", "first"], way: OLDER },
    { state: PAST, damaged: ["given up", "given up 2", "first"], way: OLDER },
    { state: JOINED, damaged: ["given up", "given up 2", "first"], way: OLDER },
  ],
  "the older way lacks something that the newest one has, and that can't be read": [
    { state: JOINED, damaged: ["given up"], unread: ["newest top"], way: AGAIN },
    { state: JOINED, damaged: ["given up"], unread: ["newest map"], way: AGAIN },
    { state: JOINED, unread: ["given up", "newest top"], way: AGAIN },
    { state: GAP, damaged: ["given up"], unread: ["newest top"], way: AGAIN },
    { state: PAST, unread: ["newest top"], way: AGAIN },
    { state: PAST, unread: ["newest map"], way: AGAIN },
    { state: JOINED, damaged: ["given up"], unread: ["first"], way: AGAIN },
    { state: PAST, unread: ["first"], way: AGAIN },
    { state: TOLD, unread: ["newest top"], way: AGAIN },
    { state: TOLD, unread: ["newest map"], damaged: ["shared"], way: AGAIN },
  ],
  "the older way lacks nothing that the newest one has, and that can't be read": [
    { state: GAP, unread: ["newest top"], way: OLDER },
    { state: GAP, unread: ["newest map"], way: OLDER },
    { state: GAP, unread: ["newest top"], damaged: ["shared"], way: OLDER },
    { state: GAP, unread: ["first"], way: OLDER },
  ],
  "the older way lacks something that the newest one has, and that has no damage of its own": [
    { state: JOINED, damaged: ["given up"], way: NEWEST },
    { state: JOINED, unread: ["given up"], way: NEWEST },
    { state: JOINED, damaged: ["given up"], unread: ["new"], way: NEWEST },
    { state: JOINED, damaged: ["given up"], unread: ["new", "new 2", "shared"], way: NEWEST },
    { state: JOINED, unread: ["given up", "new"], way: NEWEST },
    { state: JOINED, damaged: ["given up", "shared"], unread: ["new"], way: NEWEST },
    { state: GAP, damaged: ["given up"], unread: ["new", "new 2"], way: NEWEST },
    { state: PAST, way: NEWEST },
    { state: PAST, damaged: ["shared"], way: NEWEST },
    { state: PAST, unread: ["new", "shared"], way: NEWEST },
    { state: TOLD, way: NEWEST },
    { state: TOLD, unread: ["new"], way: NEWEST },
  ],
  "the older way lacks nothing that the newest one has, and that has no damage of its own": [
    { state: GAP, way: NEWEST },
    { state: GAP, damaged: ["shared"], way: NEWEST },
    { state: GAP, unread: ["shared"], way: NEWEST },
    { state: GAP, unread: ["new"], way: OLDER },
  ],
  "the older way lacks something, the newest one has damage of its own": [
    { state: JOINED, damaged: ["given up", "given up 2", "new"], way: NEWEST },
    { state: JOINED, damaged: ["given up", "new", "new 2"], way: OLDER },
    { state: JOINED, damaged: ["given up", "new"], way: OLDER },
    { state: JOINED, damaged: ["given up", "new"], unread: ["shared"], way: OLDER },
    { state: GAP, damaged: ["given up", "new"], way: NEWEST },
    { state: GAP, damaged: ["new"], way: OLDER },
    { state: PAST, damaged: ["new"], way: OLDER },
    { state: TOLD, damaged: ["new"], way: OLDER },
  ],
  "the same, and a node that can't be read changes nothing": [
    { state: JOINED, damaged: ["given up", "new"], unread: ["new 2"], way: OLDER },
    { state: JOINED, damaged: ["new"], unread: ["given up"], way: OLDER },
    { state: JOINED, damaged: ["new", "new 2"], unread: ["given up", "given up 2"], way: OLDER },
    { state: GAP, damaged: ["new"], unread: ["new 2"], way: OLDER },
    { state: GAP, damaged: ["new", "new 2"], unread: ["given up"], way: OLDER },
    { state: PAST, damaged: ["new"], unread: ["new 2"], way: OLDER },
    { state: TOLD, damaged: ["new"], unread: ["new 2"], way: OLDER },
    { state: PAST, damaged: ["given up", "given up 2", "new"], unread: ["new 2"], way: NEWEST },
    { state: PAST, damaged: ["given up", "new"], unread: ["given up 2"], way: NEWEST },
  ],
  "the same, and which one lacks fewer nodes depends on one that can't be read": [
    { state: JOINED, damaged: ["given up", "given up 2", "new"], unread: ["new 2"], way: AGAIN },
    { state: JOINED, damaged: ["new"], unread: ["given up", "given up 2"], way: AGAIN },
    { state: JOINED, damaged: ["given up", "new"], unread: ["given up 2"], way: AGAIN },
    { state: GAP, damaged: ["new"], unread: ["given up"], way: AGAIN },
    { state: PAST, damaged: ["given up", "new"], unread: ["new 2"], way: AGAIN },
    { state: PAST, damaged: ["new"], unread: ["given up", "new 2", "shared"], way: AGAIN },
  ],
  "both lack as many nodes": [
    { state: PAST, damaged: ["given up 2", "new"], way: NEWEST },
    { state: JOINED, damaged: ["given up", "new 2"], way: OLDER },
    { state: PAST, damaged: ["given up 2"], unread: ["new"], way: NEWEST },
  ],
  "the same, and only one of them has the file that is wanted": [
    { state: PAST, damaged: ["given up 2", "new"], isWanted: true, way: OLDER },
    { state: JOINED, damaged: ["given up", "new 2"], isWanted: true, way: NEWEST },
    { state: PAST, damaged: ["given up", "new"], isWanted: true, way: DAMAGED },
  ],
  "the newest one can't be read where a file is wanted, and is worse whatever comes back": [
    {
      state: JOINED,
      damaged: ["given up 2", "new 2"],
      unread: ["new"],
      isWanted: true,
      way: OLDER,
    },
    { state: PAST, damaged: ["new 2"], unread: ["new"], isWanted: true, way: OLDER },
    { state: TOLD, damaged: ["new 2"], unread: ["new"], isWanted: true, way: OLDER },
  ],
  "the newest one can't be read where a file is wanted, and may be the better one": [
    { state: JOINED, damaged: ["given up 2"], unread: ["new"], isWanted: true, way: AGAIN },
    { state: PAST, damaged: ["given up 2", "new 2"], unread: ["new"], isWanted: true, way: AGAIN },
    { state: PAST, damaged: ["shared"], unread: ["new"], isWanted: true, way: AGAIN },
    { state: PAST, damaged: ["given up 2"], unread: ["new"], isWanted: true, way: AGAIN },
  ],
}

function wayOf(file: MemoryFile, hasGap: boolean, emptied?: Emptied, needs?: Needs): Way {
  const [newest, older] = readRoots(file) as [Int32Array, Int32Array]
  try {
    const { disk } = mounted(file, SIZES, emptied, needs)
    expect(disk.loss !== undefined).toBe(hasGap)
    const tree = disk.volume.root.words[R.TREE]
    expect([newest[R.TREE], older[R.TREE]]).toContain(tree)
    return tree === newest[R.TREE] ? NEWEST : OLDER
  } catch (error) {
    if (error instanceof Unreadable) return AGAIN
    if (error instanceof VolumeError) return DAMAGED
    throw error
  }
}
const nameOf = ({ state, damaged = [], unread = [], isWanted }: Row): string => {
  const hurt = damaged.map((place) => `${place} damaged`)
  const waits = unread.map((place) => `${place} unreadable`)
  return hurt.concat(waits, isWanted ? "a file wanted" : [], state).join(", ")
}
for (const [line, rows] of Object.entries(ROWS)) {
  test.each(rows.map((row) => [nameOf(row), row.way, row] as const))(
    `${line} (%s): a start %s`,
    (_name, way, { state, damaged = [], unread = [], isWanted }) => {
      const { file, at, hasGap, wanted } = STATES[state]
      const needs: Needs = (index) => void (isWanted && index.tree.find(wanted, Item.INODE, 0))
      const left = damaged.reduce(
        (file, place) => writtenOver(file, at[place]),
        new MemoryFile(file),
      )
      const now = new PartlyRead(left)
      for (const place of unread) now.unread.add(at[place])
      expect(wayOf(now, hasGap, undefined, needs)).toBe(way)
      // Once the device gives everything again, nothing has to wait.
      now.unread.clear()
      expect(wayOf(now, hasGap, undefined, needs)).not.toBe(AGAIN)
    },
  )
}

test("a start with a folder that begins empty goes by the older record when only that one leads to its name", () => {
  const { volume, fourth } = withRoom()
  // The names of the top folder fill the first node and go on in the second one.
  for (let i = 0; i < 150; i++) expect(volume.store.mkdir(`/folder${i}`, 0o755)).toBe(0)
  settle(volume)
  const known = new Set(leavesOf(volume.disk).map(({ block }) => block))
  expect(known).toContain(fourth)
  join(volume, fourth)
  expect(volume.store.mkdir("/tmp", 0o755)).toBe(0)
  expect(volume.store.sync()).toBe(0)
  const now = goOnAfterGap(volume)
  const names = leavesOf(now.disk).findLast(({ files }) => files[0] === ROOT_INO)!
  expect([known.has(names.block), names === leavesOf(now.disk)[0]]).toEqual([false, false])
  const file = [fourth, names.block].reduce(writtenOver, new MemoryFile(now.file))
  expect(wayOf(file, true)).toBe(NEWEST)
  expect(wayOf(file, true, { name: "tmp", mode: 0o755, owner: 0 })).toBe(OLDER)
})
