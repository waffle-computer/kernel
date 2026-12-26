import { expect, test } from "bun:test"
import {
  OpenFlag,
  PAGE,
  ROOT_INO,
  type SharedStore,
  StoreErrno as Errno,
  type StoreSizes as Sizes,
} from "../../kernel/core.ts"
import { VolumeError } from "../../../store/disk/damage.ts"
import { Unreadable } from "../../../store/disk/disk-file.ts"
import { leadsToSame, R, readRoots } from "../../../store/disk/root.ts"
import { SEGMENT, SEGMENT_BLOCKS } from "../../../store/disk/space.ts"
import { badAt } from "../bad-file.ts"
import { MemoryFile } from "../memory-file.ts"
import { type Mounted, mounted } from "../mounted.ts"

/** One block of the disk that cannot be read any more, or not just now. */

const SIZES: Sizes = { inodes: 256, dentries: 512, handles: 32, pages: 256 }
const HANG_MS = 60_000
const FILES = 60
const NEW = "/new"

function put(store: SharedStore, path: string, value: number): void {
  const h = store.open(ROOT_INO, path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  expect(store.write(h, new Uint8Array(PAGE).fill(value), 0)).toBe(PAGE)
  store.close(h)
}
function save(store: SharedStore, path: string, value: number): void {
  put(store, path, value)
  expect(store.sync()).toBe(0)
}
/** What the file is filled with, or the error. */
function valueOf(store: SharedStore, path: string): number {
  const h = store.open(ROOT_INO, path, OpenFlag.READ, 0)
  if (h < 0) return h
  const page = new Uint8Array(PAGE)
  const count = store.read(h, page, 0)
  store.close(h)
  if (count !== PAGE) return Math.min(count, -1)
  return page.every((byte) => byte === page[0]) ? page[0]! : -1
}
const PATHS = [NEW].concat(Array.from({ length: FILES }, (_, i) => `/old${i}`))
const lookAll = (store: SharedStore): number[] => PATHS.map((path) => valueOf(store, path))

const hasTwoTrees = (file: MemoryFile): boolean => {
  const [newest, older] = readRoots(file)
  return older !== undefined && !leadsToSame(newest!, older)
}
function writeTree(disk: Mounted["disk"]): void {
  const { checkpoints } = disk
  disk.checkpointAt = 0
  while (disk.checkpoints === checkpoints) disk.step()
  disk.checkpointAt = 1 << 30
}
/** The files are in a tree on the disk, and some commits are only in the log. */
function withTree(file = new MemoryFile()): Mounted & { file: MemoryFile } {
  const { store, disk } = mounted(file, SIZES)
  for (let i = 0; i < FILES; i++) put(store, `/old${i}`, 1 + i)
  expect(store.sync()).toBe(0)
  writeTree(disk)
  for (let i = 1; i <= 8; i++) save(store, NEW, i)
  return { file, store, disk }
}
/** The newest record leads to a new tree, and the one before does not yet. */
function betweenTwoTrees(): MemoryFile {
  const { file, store, disk } = withTree()
  writeTree(disk)
  while (!hasTwoTrees(file)) save(store, NEW, 9)
  return file
}
/** Commits were missing. The newest record leads past that place, and the one before leads to it. */
function pastGap(): MemoryFile {
  const { file, store, disk } = withTree()
  const { segment, at } = disk.log.place
  for (let i = 0; i < 3; i++) save(store, `/gone${i}`, 1)
  const hurt = file.crashed(() => true)
  hurt.data[segment * SEGMENT + at + 40]! ^= 1
  const next = mounted(hurt, SIZES)
  expect(next.disk.loss).toBeDefined()
  for (let i = 0; !hasTwoTrees(hurt); i++) save(next.store, NEW, 100 + i)
  return hurt
}
interface State {
  readonly make: () => MemoryFile
  /** The root records that it cannot do without. */
  readonly roots: number[]
}
const STATES: Record<string, State> = {
  "with a tree and a log": { make: () => withTree().file, roots: [] },
  "between two trees": { make: betweenTwoTrees, roots: [] },
  // Without the newest one nobody would hear of what was saved after the gap.
  "after a gap, between two trees": { make: pastGap, roots: [1] },
}
/** What is missing. A rescue can find less behind that place when the block is there. */
const lossOf = ({ disk: { loss } }: Mounted): unknown => loss && [loss.place, loss.seen, loss.since]
const isBlank = (file: MemoryFile, block: number): boolean =>
  file.bytesAt(block * PAGE, PAGE).every((byte) => byte === 0)
/** All blocks with something in them, and some that are only zeros. */
const blocksOf = (file: MemoryFile): number[] =>
  Array.from({ length: file.getSize() / PAGE }, (_, i) => i).filter(
    (block) => !isBlank(file, block) || block % 64 === 63,
  )
/** What went wrong, or the volume. */
function opened(file: MemoryFile): Mounted | Error {
  try {
    return mounted(file, SIZES)
  } catch (error) {
    return error as Error
  }
}

for (const [state, { make, roots }] of Object.entries(STATES))
  test(
    `a volume ${state} opens with everything, or says that it cannot be read, whichever block that is`,
    () => {
      const file = make()
      const good = mounted(new MemoryFile(file), SIZES)
      const [values, loss] = [lookAll(good.store), lossOf(good)]
      expect(values.every((value) => value > 0)).toBe(true)
      const closed: number[] = []
      for (const block of blocksOf(file)) {
        const bad = badAt(file, block)
        const volume = opened(bad)
        if (volume instanceof Error) {
          expect(volume).toBeInstanceOf(Unreadable)
          closed.push(block)
          bad.bad = -1
          expect(lookAll(mounted(bad, SIZES).store)).toEqual(values)
          continue
        }
        expect(lossOf(volume)).toEqual(loss)
        const wrong = lookAll(volume.store).filter((value, i) => value !== values[i])
        // Only the file whose contents are there cannot be read.
        expect(wrong.length).toBeLessThan(2)
        expect(wrong.every((value) => value === -Errno.IO)).toBe(true)
      }
      expect(closed.filter((block) => block < 2)).toEqual(roots)
      expect(closed.length).toBeLessThan(blocksOf(file).length / 2)
    },
    HANG_MS,
  )

test("a volume opens, saves and opens again when the device cannot read a root record, the map, the rest of the log or the last contents", () => {
  const { file, disk } = withTree()
  const { segment, at } = disk.log.place
  const map = readRoots(file)[1]![R.MAP]!
  const last = disk.index.blockOf(FILES + 2, 0)
  const places = {
    "one root record": 0,
    "the other one": 1,
    "the end of the log's segment": (segment + 1) * SEGMENT_BLOCKS - 1,
    "right behind the next group": segment * SEGMENT_BLOCKS + at / PAGE + 1,
    "the last contents": last,
  }
  expect([map > 1, last > 1]).toEqual([true, true])
  for (const [place, block] of Object.entries(places)) {
    const bad = badAt(file, block)
    const { store } = mounted(bad, SIZES)
    expect([place, valueOf(store, NEW)]).toEqual([place, block === last ? -Errno.IO : 8])
    for (let i = 0; i < 12; i++) save(store, NEW, 20 + i)
    const next = mounted(bad.crashed(() => false) as MemoryFile, SIZES)
    expect(next.disk.loss).toBeUndefined()
    expect(lookAll(next.store)).toEqual([31, ...lookAll(store).slice(1)])
  }
})

/** A volume with this block unread opens, and everything is there. */
function opensWithAll(file: MemoryFile, block: number): void {
  const good = lookAll(mounted(new MemoryFile(file), SIZES).store)
  const { store, disk } = mounted(badAt(file, block), SIZES)
  expect(disk.loss).toBeUndefined()
  expect(lookAll(store)).toEqual(good)
}
test("a volume opens with the newest tree when the device cannot read the log that leads there from the one before", () => {
  const file = betweenTwoTrees()
  const [newest, older] = readRoots(file).map((root) => root[R.LOG_BLOCK]!)
  expect(older).toBeLessThan(newest!)
  opensWithAll(file, older!)
})

test("a block that cannot be read counts only in its own segment of the log", () => {
  const { file, store, disk } = withTree()
  const { segment } = disk.log.place
  for (let i = 0; disk.log.place.at < 200 * PAGE; i++) save(store, NEW, 1 + (i % 99))
  writeTree(disk)
  for (let i = 0; disk.log.place.segment === segment; i++) save(store, NEW, 101 + (i % 99))
  for (let i = 0; i < 3; i++) save(store, NEW, 201 + i)
  expect(hasTwoTrees(file)).toBe(false)
  // Where the log ends in the next segment. In this one, the tree has everything up to there and further.
  opensWithAll(file, segment * SEGMENT_BLOCKS + disk.log.place.at / PAGE)
})

test("a commit is not given up when the device cannot read a part of its records", () => {
  const { file, store, disk } = withTree()
  const from = disk.log.place
  for (let i = 0; i < 100; i++)
    expect(store.mkdir(ROOT_INO, `/folder-with-a-long-name-${i}`, 0o755)).toBe(0)
  expect(store.sync()).toBe(0)
  const to = disk.log.place
  expect([to.segment, to.group]).toEqual([from.segment, from.group + 1])
  expect(to.at - from.at).toBeGreaterThan(2 * PAGE)
  for (let at = from.at; at < to.at; at += PAGE)
    expect(opened(badAt(file, from.segment * SEGMENT_BLOCKS + at / PAGE))).toBeInstanceOf(
      Unreadable,
    )
})

test("a commit whose contents are wrong in one place is left out, also when the device cannot read another place", () => {
  const { file, store, disk } = withTree()
  const h = store.open(ROOT_INO, NEW, OpenFlag.WRITE, 0)
  expect(store.write(h, new Uint8Array(3 * PAGE).fill(99), 0)).toBe(3 * PAGE)
  store.close(h)
  expect(store.sync()).toBe(0)
  const [first, second, third] = [0, 1, 2].map((page) => disk.index.blockOf(FILES + 2, page))
  expect([second, third]).toEqual([first! + 1, first! + 2])
  const torn = file.crashed(() => true)
  torn.data[second! * PAGE + 60]! ^= 1
  const without = mounted(new MemoryFile(torn), SIZES)
  expect(valueOf(without.store, NEW)).toBe(8)
  for (const block of [first!, third!]) {
    const volume = mounted(badAt(torn, block), SIZES)
    expect(lookAll(volume.store)).toEqual(lookAll(without.store))
    expect(lossOf(volume)).toEqual(lossOf(without))
  }
})

test("a volume is never called damaged when the device cannot read the other half of it", () => {
  const file = betweenTwoTrees()
  let refused = 0
  for (const place of [0, 1]) {
    const torn = file.crashed(() => true)
    torn.data[place * PAGE + 60]! ^= 1
    for (const block of blocksOf(file)) {
      const volume = opened(badAt(torn, block))
      expect(volume).not.toBeInstanceOf(VolumeError)
      if (!(volume instanceof Error)) continue
      expect(volume).toBeInstanceOf(Unreadable)
      refused++
    }
  }
  expect(refused).toBeGreaterThan(2)
})

test("nothing is begun anew over a file whose root record cannot be read", () => {
  const { file } = withTree()
  for (const place of [0, 1]) {
    const cut = file.crashed(() => true)
    cut.data.fill(0, (1 - place) * PAGE, (2 - place) * PAGE)
    const before = Bun.hash(cut.data)
    const bad = badAt(cut, place)
    expect(opened(bad)).toBeInstanceOf(Unreadable)
    expect(Bun.hash(bad.data)).toBe(before)
  }
})
