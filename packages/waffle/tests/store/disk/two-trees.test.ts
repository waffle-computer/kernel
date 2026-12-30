import { afterAll, expect, test } from "bun:test"
import { OpenFlag, ROOT_INO } from "../../../kernel/tables/files.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import type { Needs } from "../../../store/disk/volume.ts"
import { join, leavesOf, lostOne, settle, type Volume, writeTree, writtenOver } from "../leaves.ts"
import { MemoryFile } from "../memory-file.ts"
import {
  GAP,
  goOnAfterGap,
  hurt,
  JOINED,
  type Made,
  needsFile,
  PAST,
  type Place,
  type State,
  STATES,
  TOLD,
  Way,
  wayOf,
  withRoom,
} from "../two-ways.ts"
await chooseForFile(afterAll)

/** Each line of the table above `open` in `store/disk/volume.ts`: two root records, two trees, and what a start does. */

interface Row {
  readonly state: State
  readonly damaged?: readonly Place[]
  readonly unread?: readonly Place[]
  /** Whoever opens the volume can't do without the file that is `wanted`. */
  readonly isWanted?: true
  readonly way: Way
}
const { OLDER, NEWEST, AGAIN, DAMAGED } = Way
const made = Object.fromEntries(
  Object.entries(STATES).map(([state, make]) => [state, make()]),
) as Record<State, Made>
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
    { state: TOLD, unread: ["newest map"], damaged: ["shared"], way: AGAIN },
  ],
  "the older way lacks nothing that the newest one has, and that can't be read": [
    { state: GAP, unread: ["newest top"], way: OLDER },
    { state: GAP, unread: ["newest map"], way: OLDER },
    { state: GAP, unread: ["newest top"], damaged: ["shared"], way: OLDER },
    { state: GAP, unread: ["first"], way: OLDER },
    { state: TOLD, unread: ["newest top"], way: OLDER },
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
  ],
  "the older way lacks nothing that the newest one has, and that has no damage of its own": [
    { state: GAP, way: NEWEST },
    { state: GAP, damaged: ["shared"], way: NEWEST },
    { state: GAP, unread: ["shared"], way: NEWEST },
    { state: GAP, unread: ["new"], way: OLDER },
    { state: TOLD, way: NEWEST },
    { state: TOLD, unread: ["new"], way: OLDER },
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
  "one record can't be read, and the other way lacks nothing": [
    { state: JOINED, unread: ["newest record"], way: OLDER },
    { state: JOINED, unread: ["older record"], way: NEWEST },
    { state: PAST, unread: ["older record"], way: NEWEST },
    { state: TOLD, unread: ["newest record"], way: OLDER },
  ],
  "one record can't be read, and the other way lacks something": [
    { state: JOINED, unread: ["newest record"], damaged: ["given up"], way: AGAIN },
    { state: JOINED, unread: ["newest record", "given up"], way: AGAIN },
    { state: JOINED, unread: ["newest record"], damaged: ["older top"], way: AGAIN },
    { state: JOINED, unread: ["older record"], damaged: ["new"], way: AGAIN },
    { state: JOINED, unread: ["older record"], damaged: ["shared"], way: AGAIN },
    { state: JOINED, unread: ["older record", "new"], way: AGAIN },
    { state: PAST, unread: ["newest record"], way: AGAIN },
    { state: PAST, unread: ["older record"], damaged: ["new"], way: AGAIN },
    { state: GAP, unread: ["newest record"], way: AGAIN },
    { state: TOLD, unread: ["older record"], way: AGAIN },
  ],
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
      const volume = made[state]
      const needs: Needs | undefined = isWanted && needsFile(volume)
      const { hasGap } = volume
      const now = hurt(volume, damaged, unread)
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

const NEW = OpenFlag.CREAT | OpenFlag.WRITE
/** The tree has the list of files without a name as items of this one. */
const NO_FILE = 0
const topNode = ({ disk }: Volume) => leavesOf(disk).find(({ files }) => files.includes(ROOT_INO))!
/** With fewer the first node could have room for the one with the top folder, wherever they were split, and the two would be joined. */
const OPEN = 400
/** So many files are open and have no name that their list takes all of the first node, and the top folder begins another one. */
function fillList(volume: Volume): void {
  const { store } = volume
  const paths = Array.from({ length: OPEN }, (_, i) => `/open${i}`)
  const handles = paths.map((path) => store.open(path, NEW, 0o644))
  for (const path of paths) expect(store.unlink(path)).toBe(0)
  expect(store.sync()).toBe(0)
  for (const handle of handles.toReversed()) {
    if (topNode(volume).files[0] === ROOT_INO) return
    expect([store.close(handle), store.sync()]).toEqual([0, 0])
  }
}
const FIRST_NODES: Record<string, (volume: Volume) => ReturnType<typeof topNode>> = {
  "the list of files without a name": ({ disk }) => leavesOf(disk)[0]!,
  "the top folder": topNode,
}
test.each(Object.entries(FIRST_NODES))(
  "a start goes by the older record when only that one leads to %s",
  (_, nodeOf) => {
    const { volume, fourth, before } = withRoom()
    fillList(volume)
    join(volume, fourth)
    writeTree(volume)
    const [list, top] = [leavesOf(volume.disk)[0]!, topNode(volume)]
    expect([new Set(list.files), top.files[0]]).toEqual([new Set([NO_FILE]), ROOT_INO])
    const { block } = nodeOf(volume)
    expect(before.has(block)).toBe(false)
    const file = writtenOver(lostOne(volume), fourth)
    expect(wayOf(new MemoryFile(file), true)).toBe(NEWEST)
    expect(wayOf(writtenOver(file, block), true)).toBe(OLDER)
  },
)
