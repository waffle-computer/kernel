import type { Programs } from "../programs.ts"
import { afterAll, expect, test } from "bun:test"
import {
  layoutOf,
  OpenFlag,
  PAGE,
  StoreErrno as Errno,
  type StoreSizes as Sizes,
} from "../../kernel/core.ts"
import { VolumeError } from "../../../store/disk/damage.ts"
import { Unreadable } from "../../../store/disk/disk-file.ts"
import { leadsToSame, R, readRoots } from "../../../store/disk/root.ts"
import type { LogPlace } from "../../../store/disk/segment-log.ts"
import { SEGMENT, SEGMENT_BLOCKS } from "../../../store/disk/space.ts"
import { lostSince } from "../../../store/disk/disk-hold.ts"
import type { OpenFile } from "../../../store/disk/disk-loop.ts"
import { openWithRetries } from "../../../store/disk/volume.ts"
import { msAt } from "../../../store/time.ts"
import { BadFile, badAt } from "../bad-file.ts"
import { MemoryFile } from "../memory-file.ts"
import { type Mounted, mounted } from "../mounted.ts"
import { chooseForFile } from "../../kernel/scene.ts"

await chooseForFile(afterAll)

/** One block of the disk that cannot be read any more, or not just now. */

const SIZES: Sizes = { inodes: 256, dentries: 512, handles: 32, pages: 256 }
const HANG_MS = 60_000
const FILES = 60
const NEW = "/new"
const DISK = 9

function put(store: Programs, path: string, value: number): void {
  const h = store.open(path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  expect(store.write(h, new Uint8Array(PAGE).fill(value), 0)).toBe(PAGE)
  store.close(h)
}
function save(store: Programs, path: string, value: number): void {
  put(store, path, value)
  expect(store.sync()).toBe(0)
}
/** One commit with more records than a block has room for. */
function makeFolders(store: Programs): void {
  for (let i = 0; i < 100; i++) expect(store.mkdir(`/folder-with-a-long-name-${i}`, 0o755)).toBe(0)
  expect(store.sync()).toBe(0)
}
const blockAt = ({ segment, at }: LogPlace): number => segment * SEGMENT_BLOCKS + at / PAGE
/** The same contents, but for one byte. */
function damagedAt(from: MemoryFile, block: number): MemoryFile {
  const file = new MemoryFile(from)
  file.data[block * PAGE + 40]! ^= 1
  return file
}
/** What the file is filled with, or the error. */
function valueOf(store: Programs, path: string): number {
  const h = store.open(path, OpenFlag.READ, 0)
  if (h < 0) return h
  const page = new Uint8Array(PAGE)
  const count = store.read(h, page, 0)
  store.close(h)
  if (count !== PAGE) return Math.min(count, -1)
  return page.every((byte) => byte === page[0]) ? page[0]! : -1
}
/** The folder with all files after the first `FILES`. */
const FAR = "/far"
const pathOf = (i: number): string => `${i < FILES ? "" : FAR}/old${i}`
const pathsOf = (files: number): string[] =>
  [NEW].concat(Array.from({ length: files }, (_, i) => pathOf(i)))
const lookAll = (store: Programs, files = FILES): number[] =>
  pathsOf(files).map((path) => valueOf(store, path))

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
function withTree(files = FILES): Mounted & { file: MemoryFile } {
  const file = new MemoryFile()
  const { store, disk } = mounted(file, SIZES)
  if (files > FILES) expect(store.mkdir(FAR, 0o755)).toBe(0)
  for (let i = 0; i < files; i++) put(store, pathOf(i), 1 + i)
  expect(store.sync()).toBe(0)
  writeTree(disk)
  for (let i = 1; i <= 8; i++) save(store, NEW, i)
  return { file, store, disk }
}
/** The newest record leads to a new tree, and the one before does not yet. */
function betweenTwoTrees(files = FILES): MemoryFile {
  const { file, store, disk } = withTree(files)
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
  "between two trees": { make: () => betweenTwoTrees(), roots: [] },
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

test("a volume opens, saves and opens again when the device cannot read a root record, a place in the log that it needs nothing from, or the last contents", () => {
  const { file, disk } = withTree()
  const { segment, at } = disk.log.place
  const last = disk.index.blockOf(FILES + 2, 0)
  const places = {
    "one root record": 0,
    "the other one": 1,
    "the end of the log's segment": (segment + 1) * SEGMENT_BLOCKS - 1,
    "right behind the next group": segment * SEGMENT_BLOCKS + at / PAGE + 1,
    "the log before the tree": readRoots(file)[0]![R.LOG_BLOCK]! - 1,
    "the last contents": last,
  }
  const isSigned = (block: number): boolean =>
    block !== last && block !== places["the log before the tree"]
  expect(last).toBeGreaterThan(1)
  expect(Math.floor(places["the log before the tree"] / SEGMENT_BLOCKS)).toBe(segment)
  for (const [place, block] of Object.entries(places)) {
    const bad = badAt(file, block)
    const { store, disk } = mounted(bad, SIZES)
    expect([place, valueOf(store, NEW)]).toEqual([place, block === last ? -Errno.IO : 8])
    // Behind the tree, or in a root record, there could have been a sign that something is missing.
    expect([place, lostSince(store.w)]).toEqual([
      place,
      isSigned(block) ? msAt(disk.index.latest, 0) : undefined,
    ])
    for (let i = 0; i < 12; i++) save(store, NEW, 20 + i)
    const next = mounted(
      badAt(
        bad.crashed(() => false),
        bad.bad,
      ),
      SIZES,
    )
    expect([place, lostSince(next.store.w)]).toEqual([place, undefined])
    expect(lookAll(next.store)).toEqual([31, ...lookAll(store).slice(1)])
  }
})

test("whoever only reads hears no more of a place in the log that could not be read once the disk Worker had time", () => {
  const { file, disk } = withTree()
  const bad = badAt(file, blockAt(disk.log.place) + 1)
  const first = mounted(bad, SIZES)
  expect(lostSince(first.store.w)).toBeDefined()
  while (first.disk.step());
  const next = mounted(
    badAt(
      bad.crashed(() => false),
      bad.bad,
    ),
    SIZES,
  )
  expect(lostSince(next.store.w)).toBeUndefined()
  expect(lookAll(next.store)).toEqual(lookAll(first.store))
})

/** A saved commit is missing, and one place tells of that. */
interface Sign {
  readonly file: MemoryFile
  readonly block: number
}
function laterCommit(): Sign {
  const { file, store, disk } = withTree()
  const gone = blockAt(disk.log.place)
  save(store, NEW, 50)
  const block = blockAt(disk.log.place)
  save(store, NEW, 51)
  return { file: damagedAt(file, gone), block }
}
function newestRecord(): Sign {
  const { file, store, disk } = withTree()
  const begins = new Map<number, number>()
  const next = (): void => {
    const from = blockAt(disk.log.place)
    save(store, NEW, 50)
    begins.set(disk.log.group, from)
  }
  next()
  writeTree(disk)
  for (;;) {
    next()
    const [newest, older] = readRoots(file)
    const [saved, from] = [newest![R.LOG_SAVED]!, begins.get(newest![R.LOG_SAVED]!)]
    // Its tree does not have that commit, and the older one does not say that it was saved.
    if (!from || newest![R.LOG_GROUP]! >= saved || older![R.LOG_SAVED]! >= saved) continue
    const cut = file.crashed(() => true)
    cut.data.fill(0, from * PAGE, blockAt(disk.log.place) * PAGE)
    return { file: cut, block: newest![R.GENERATION]! & 1 }
  }
}
test.each([
  ["a later commit", laterCommit],
  ["the newest root record", newestRecord],
])(
  "a commit is missing and the device cannot read the only sign of it, %s: the volume opens and says so once",
  (_, make) => {
    const { file, block } = make()
    const known = mounted(new MemoryFile(file), SIZES)
    expect(known.disk.loss).toBeDefined()
    const bad = badAt(file, block)
    const { store, disk } = mounted(bad, SIZES)
    expect(disk.loss).toBeUndefined()
    expect(lostSince(store.w)).toBe(lostSince(known.store.w)!)
    expect(lookAll(store)).toEqual(lookAll(known.store))
    save(store, NEW, 60)
    // Also when that place could be read again now.
    for (const left of [bad.bad, -1]) {
      const next = mounted(
        badAt(
          bad.crashed(() => false),
          left,
        ),
        SIZES,
      )
      expect(lostSince(next.store.w)).toBeUndefined()
      expect(valueOf(next.store, NEW)).toBe(60)
    }
  },
)

/** What the disk Worker opens. The device gives the block after so many tries. */
class Hesitating extends BadFile implements OpenFile {
  readonly isLost = false
  tries = 0
  constructor(
    from: MemoryFile,
    block: number,
    private readonly most: number,
  ) {
    super(from)
    this.bad = block
  }
  override read(into: Uint8Array, options: { at: number }): number {
    try {
      return super.read(into, options)
    } catch (error) {
      if (++this.tries === this.most) this.bad = -1
      throw error
    }
  }
  isSiteKept(): Promise<boolean> {
    return Promise.resolve(true)
  }
  isCurrent(): Promise<boolean> {
    return Promise.resolve(true)
  }
  reopen(): Promise<boolean> {
    return Promise.resolve(true)
  }
}
test("a start looks again before it says that something may be missing, or that it cannot go on", async () => {
  const { file, disk } = withTree()
  const next = blockAt(disk.log.place)
  const at = layoutOf(SIZES)
  const start = (from: Hesitating) =>
    openWithRetries(new SharedArrayBuffer(at.bytes), at, DISK, from).then(
      ({ volume }) => volume.doubt !== undefined,
    )
  // A root record, a place where a later commit could be, and the place of the next one.
  for (const block of [0, 1, next + 1, next])
    expect([block, await start(new Hesitating(file, block, 3))]).toEqual([block, false])
  for (const block of [0, 1, next + 1])
    expect([block, await start(new Hesitating(file, block, Infinity))]).toEqual([block, true])
  await expect(start(new Hesitating(file, next, Infinity))).rejects.toBeInstanceOf(Unreadable)
})

test("a start does not go on without the map of used blocks, and only a damaged one makes the volume damaged", () => {
  const { file } = withTree()
  const [newest, older] = readRoots(file).map((root) => root[R.MAP]!)
  expect([newest, newest! > 1]).toEqual([older, true])
  expect(opened(badAt(file, newest!))).toBeInstanceOf(Unreadable)
  expect(opened(damagedAt(file, newest!))).toBeInstanceOf(VolumeError)
})

/** So many files that the tree has leaves which neither a start nor the root folder needs. */
const MANY = 200
/** What comes first is the root folder, and last is the file that the log changes. */
function leavesOf({ index }: Mounted["disk"]): number[] {
  const leaves: number[] = []
  index.tree.each(({ block, level }) => void (level === 0 && leaves.push(block)))
  expect(leaves.length).toBeGreaterThan(3)
  return leaves
}
const HurtBy = { DAMAGE: "is damaged", DEVICE: "cannot be read" } as const
type HurtBy = (typeof HurtBy)[keyof typeof HurtBy]
const hurtAt: Record<HurtBy, (file: MemoryFile, block: number) => MemoryFile> = {
  [HurtBy.DAMAGE]: damagedAt,
  [HurtBy.DEVICE]: badAt,
}
test.each([
  [R.TREE, "tree", HurtBy.DAMAGE],
  [R.TREE, "tree", HurtBy.DEVICE],
  [R.MAP, "map", HurtBy.DAMAGE],
  [R.MAP, "map", HurtBy.DEVICE],
])(
  "between two trees, with the older one's word %i damaged (its %s), the newest opens although one of its leaves %s",
  (word, _, how) => {
    const file = betweenTwoTrees(MANY)
    const [newest, older] = readRoots(file)
    expect(older![word]).not.toBe(newest![word]!)
    const torn = damagedAt(file, older![word]!)
    const { store, disk } = mounted(new MemoryFile(torn), SIZES)
    const good = lookAll(store, MANY)
    const volume = mounted(hurtAt[how](torn, leavesOf(disk).at(-2)!), SIZES)
    expect(volume.disk.loss).toBeUndefined()
    const now = lookAll(volume.store, MANY)
    const wrong = now.flatMap((value, i) => (value === good[i] ? [] : [[value, pathOf(i - 1)]]))
    expect(wrong.length).toBeGreaterThan(0)
    for (const [value, path] of wrong)
      expect([value, path]).toEqual([-Errno.IO, expect.stringContaining(FAR)])
  },
)

test("between two trees, with a damaged leaf in the newest, a volume waits until the device can read the older one", () => {
  const file = betweenTwoTrees(MANY)
  const good = lookAll(mounted(new MemoryFile(file), SIZES).store, MANY)
  const older = readRoots(file)[1]![R.TREE]!
  // A start that cannot use the older one has the leaves of the newest.
  const [top] = leavesOf(mounted(damagedAt(file, older), SIZES).disk)
  expect(top).toBeGreaterThan(1)
  const torn = damagedAt(file, top!)
  expect(opened(damagedAt(torn, older))).toBeInstanceOf(VolumeError)
  expect(opened(badAt(torn, older))).toBeInstanceOf(Unreadable)
  expect(lookAll(mounted(torn, SIZES).store, MANY)).toEqual(good)
})

test("a later commit that the device can read only in part is a sign that one before it is missing", () => {
  const { file, store, disk } = withTree()
  const gone = disk.log.place
  save(store, NEW, 50)
  const from = disk.log.place
  makeFolders(store)
  const to = disk.log.place
  expect([to.segment, from.segment]).toEqual([gone.segment, gone.segment])
  expect(to.at - from.at).toBeGreaterThan(2 * PAGE)
  // The root records do not say that either of the two was saved.
  for (const root of readRoots(file)) expect(root[R.LOG_SAVED]).toBeLessThanOrEqual(gone.group)
  const hurt = damagedAt(file, blockAt(gone))
  expect(mounted(new MemoryFile(hurt), SIZES).disk.loss?.seen).toBe(to.group)
  for (let block = blockAt(from) + 1; block < blockAt(to); block++)
    expect(opened(badAt(hurt, block))).toBeInstanceOf(Unreadable)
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
  makeFolders(store)
  const to = disk.log.place
  expect([to.segment, to.group]).toEqual([from.segment, from.group + 1])
  expect(to.at - from.at).toBeGreaterThan(2 * PAGE)
  for (let block = blockAt(from); block < blockAt(to); block++)
    expect(opened(badAt(file, block))).toBeInstanceOf(Unreadable)
  // Once a tree has them, nobody needs them there any more.
  writeTree(disk)
  while (readRoots(file).some((root) => root[R.LOG_GROUP]! < to.group)) save(store, NEW, 60)
  for (let block = blockAt(from); block < blockAt(to); block++) opensWithAll(file, block)
})

test("a commit whose contents are wrong in one place is left out, also when the device cannot read another place", () => {
  const { file, store, disk } = withTree()
  const h = store.open(NEW, OpenFlag.WRITE, 0)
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
