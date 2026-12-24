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
import { HandleLost, Unreadable } from "../../../store/disk/disk-file.ts"
import { leadsToSame, R, readRoots } from "../../../store/disk/root.ts"
import { SEGMENT, SEGMENT_BLOCKS } from "../../../store/disk/space.ts"
import { MemoryFile } from "../memory-file.ts"
import { type Mounted, mounted } from "../mounted.ts"

/** One block of the disk that cannot be read any more, or not just now. */

const SIZES: Sizes = { inodes: 256, dentries: 512, handles: 32, pages: 256 }
const HANG_MS = 60_000
const FILES = 60
const NEW = "/new"

class BadFile extends MemoryFile {
  bad = -1
  override read(into: Uint8Array, options: { at: number }): number {
    const from = this.bad * PAGE
    if (options.at < from + PAGE && options.at + into.length > from)
      throw new DOMException("the device fails", "UnknownError")
    return super.read(into, options)
  }
  /** A disk puts a block that is written anew somewhere else. */
  override write(from: Uint8Array, options: { at: number }): number {
    if (options.at <= this.bad * PAGE && options.at + from.length >= (this.bad + 1) * PAGE)
      this.bad = -1
    return super.write(from, options)
  }
}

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
  readonly roots: readonly number[]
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
function badAt(from: MemoryFile, block: number): BadFile {
  const file = new BadFile(from)
  file.bad = block
  return file
}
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

/** A volume that would give most of its file back. */
function mostlyEmpty(): Mounted & { file: MemoryFile } {
  const file = new MemoryFile()
  const { store, disk } = mounted(file, { ...SIZES, pages: 1024 })
  const large = new Uint8Array(SEGMENT)
  for (let i = 0; i < 48; i++) {
    const h = store.open(ROOT_INO, `/large${i}`, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
    expect(store.write(h, large.fill(i + 1), 0)).toBe(SEGMENT)
    store.close(h)
    expect(store.sync()).toBe(0)
  }
  for (let i = 0; i < 48; i++) expect(store.unlink(ROOT_INO, `/large${i}`)).toBe(0)
  return { file, store, disk }
}
function refuseShorter(file: MemoryFile, error: Error): { count: number } {
  const refused = { count: 0 }
  file.truncate = (size) => {
    if (size >= file.getSize()) return MemoryFile.prototype.truncate.call(file, size)
    refused.count++
    throw error
  }
  return refused
}
test("a file that cannot be made shorter stays as long as it is, and everything is saved", () => {
  const { file, store } = mostlyEmpty()
  const size = file.getSize()
  const refused = refuseShorter(file, new DOMException("no", "InvalidStateError"))
  for (let i = 1; i <= 12; i++) save(store, NEW, i)
  expect(refused.count).toBeGreaterThan(0)
  expect(file.getSize()).toBe(size)
  expect(
    valueOf(
      mounted(
        file.crashed(() => false),
        SIZES,
      ).store,
      NEW,
    ),
  ).toBe(12)
})

test("an open file that ends when it is made shorter is opened again", () => {
  const { file, store, disk } = mostlyEmpty()
  const refused = refuseShorter(file, new HandleLost("ended"))
  for (let i = 1; refused.count === 0; i++) {
    put(store, NEW, i)
    store.sync()
  }
  expect(disk.isStillMine()).toBe(true)
  file.truncate = MemoryFile.prototype.truncate
  save(store, NEW, 99)
  expect(
    valueOf(
      mounted(
        file.crashed(() => false),
        SIZES,
      ).store,
      NEW,
    ),
  ).toBe(99)
})
