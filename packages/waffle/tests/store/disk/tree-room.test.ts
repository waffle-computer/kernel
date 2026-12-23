import { expect, test } from "bun:test"
import {
  check,
  checkDisk,
  layoutOf,
  type Layout,
  PAGE,
  type StoreSizes as Sizes,
  SharedStore,
  StoreErrno as Errno,
  OpenFlag,
  ROOT_INO,
} from "../../kernel/core.ts"
import { ROOT_BLOCKS, SEGMENT, SEGMENT_BLOCKS, Space } from "../../../store/disk/space.ts"
import { openVolume } from "../../../store/disk/volume.ts"
import { MemoryFile } from "../memory-file.ts"

const SIZES: Sizes = { inodes: 4096, dentries: 8192, handles: 32, pages: 96 }
const FILES = 2600
const NEW = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ
const at: Layout = layoutOf(SIZES)

function mounted(file: MemoryFile): { store: SharedStore; disk: ReturnType<typeof openVolume> } {
  const memory = new SharedArrayBuffer(at.bytes)
  const disk = openVolume(memory, at, 9, file)
  const store = new SharedStore(memory, at, 1)
  store.onSync = () => disk.commit()
  store.loader = disk.loader
  return { store, disk }
}
function random(seed: number): (below: number) => number {
  let x = seed
  return (below) => {
    x = (Math.imul(x ^ (x >>> 15), 0x2c1b3c6d) + 0x9e3779b9) | 0
    return ((((x ^ (x >>> 13)) >>> 0) / 2 ** 32) * below) | 0
  }
}

/**
 * A tree that is being written may not take a block that a commit has freed or used meanwhile. A mount that begins with
 * this tree reads those commits after it, and would give the block to somebody else.
 */
test.each([1, 2, 3])(
  "on a volume that is nearly full, trees are finished while programs delete and write, seed %p",
  (seed) => {
    const r = random(seed)
    const file = new MemoryFile()
    const { store, disk } = mounted(file)
    disk.checkpointAt = 1 << 14
    const wanted = new Map<number, number>()
    const path = (i: number): string => `/${i % 20}/${i}`
    const write = (i: number, value: number): number => {
      const h = store.open(ROOT_INO, path(i), NEW, 0o644)
      if (h < 0) return h
      const n = store.write(h, new Uint8Array(PAGE).fill(value), 0)
      store.close(h)
      // A new file without contents is there all the same.
      wanted.set(i, n < 0 ? (wanted.get(i) ?? -1) : value)
      return n
    }
    for (let i = 0; i < 20; i++) expect(store.mkdir(ROOT_INO, `/${i}`, 0o755)).toBe(0)
    for (let i = 0; i < FILES; i++) expect(write(i, i & 127)).toBe(PAGE)
    expect(disk.commit()).toBe(0)
    while (disk.step());
    // From here on the file may not grow by more than this.
    file.limit = file.data.length + SEGMENT
    const trees = disk.checkpoints
    let refused = 0
    let growing = FILES
    for (let round = 0; round < 250; round++) {
      // Fill it up, and then replace what is there.
      for (let i = 0; i < 12; i++)
        if (write(growing, growing & 127) === -Errno.NOSPC) refused++
        else growing++
      for (let i = 0; i < 25; i++) {
        const old = r(growing)
        if (r(2) === 0) write(old, r(127))
        else if (store.unlink(ROOT_INO, path(old)) === 0) wanted.delete(old)
      }
      expect(disk.commit()).toBeOneOf([0, -Errno.NOSPC])
      disk.step()
      if (round % 2 !== 0) continue
      const after = mounted(file.crashed(() => r(2) === 0))
      expect(checkDisk(after.store, after.disk)).toEqual([])
      expect(check(after.store)).toEqual([])
    }
    expect(disk.checkpoints - trees).toBeGreaterThan(10)
    expect(refused).toBeGreaterThan(50)
    expect(disk.commit()).toBe(0)
    const { store: after } = mounted(file.crashed(() => false))
    const into = new Uint8Array(PAGE)
    for (const [i, value] of wanted) {
      const h = after.open(ROOT_INO, path(i), OpenFlag.READ, 0)
      expect(h).toBeGreaterThan(0)
      const n = after.read(h, into, 0)
      after.close(h)
      if (value >= 0) expect([i, n, into[0], into[PAGE - 1]]).toEqual([i, PAGE, value, value])
    }
  },
  60_000,
)

/** The same with one tree and one commit that frees much at once, for every place where the tree can begin in a segment. */
test("a tree takes no block that a commit has freed since it began", () => {
  for (let before = 1; before <= 256; before += 17) {
    const file = new MemoryFile()
    const { store, disk } = mounted(file)
    disk.checkpointAt = Infinity
    const put = (path: string, pages: number): void => {
      const h = store.open(ROOT_INO, path, NEW, 0o644)
      for (let i = 0; i < pages; i++)
        expect(store.write(h, new Uint8Array(PAGE).fill(3), i * PAGE)).toBe(PAGE)
      store.close(h)
    }
    for (let i = 0; i < 20; i++) expect(store.mkdir(ROOT_INO, `/${i}`, 0o755)).toBe(0)
    for (let i = 0; i < FILES; i++) put(`/${i % 20}/${i}`, 0)
    for (let i = 0; i < 4; i++) put(`/large${i}`, 70)
    put("/before", before)
    expect(disk.commit()).toBe(0)
    disk.checkpointAt = 0
    // Too large for one step.
    expect(disk.step()).toBe(true)
    for (let i = 0; i < 4; i++) {
      expect(store.unlink(ROOT_INO, `/large${i}`)).toBe(0)
      expect(disk.commit()).toBe(0)
      disk.step()
    }
    expect(disk.checkpoints).toBeGreaterThan(0)
    disk.checkpointAt = Infinity
    const after = mounted(file.crashed(() => false))
    expect([before, checkDisk(after.store, after.disk)]).toEqual([before, []])
  }
}, 60_000)

test("a tree leaves the blocks alone that came free since it was begun, however long it takes", () => {
  const space = new Space(new MemoryFile())
  // Nothing else is free in the first two segments.
  space.markRun(ROOT_BLOCKS, 2 * SEGMENT_BLOCKS - ROOT_BLOCKS)
  space.beginTree()
  for (let i = 0; i < SEGMENT_BLOCKS / 2; i++) space.release(SEGMENT_BLOCKS + i)
  expect(space.takeForTree(8).block).toBeGreaterThanOrEqual(2 * SEGMENT_BLOCKS)
})

const NAMES = ["/a", "/b"]
/** One file in a volume that cannot get any larger. */
function fullVolume(): { file: MemoryFile } & ReturnType<typeof mounted> {
  const file = new MemoryFile()
  const { store, disk } = mounted(file)
  const h = store.open(ROOT_INO, "/a", NEW, 0o644)
  expect(store.write(h, new Uint8Array(PAGE).fill(7), 0)).toBe(PAGE)
  expect(disk.commit()).toBe(0)
  file.limit = file.data.length
  return { file, store, disk }
}
function renameAndSave({ store, disk }: ReturnType<typeof mounted>, turn: number): void {
  expect(store.rename(ROOT_INO, NAMES[turn & 1]!, ROOT_INO, NAMES[(turn + 1) & 1]!)).toBe(0)
  expect([turn, disk.commit()]).toEqual([turn, 0])
}
/** After an even number of renames, whatever a crash loses of what was not flushed. */
function expectWhole(file: MemoryFile): void {
  expect(file.data.length).toBe(file.limit)
  const after = mounted(file.crashed(() => false))
  expect(checkDisk(after.store, after.disk)).toEqual([])
  const again = after.store.open(ROOT_INO, "/a", OpenFlag.READ, 0)
  const into = new Uint8Array(PAGE)
  expect(after.store.read(again, into, 0)).toBe(PAGE)
  expect(into[0]).toBe(7)
}

test("a full volume takes changes without end, also when nothing runs between its commits", () => {
  const { file, ...volume } = fullVolume()
  for (let turn = 0; turn < 3000; turn++) renameAndSave(volume, turn)
  expectWhole(file)
})

test("a full volume takes changes without end, also when every opening lives for one commit only", () => {
  const { file } = fullVolume()
  for (let turn = 0; turn < 3000; turn++) renameAndSave(mounted(file), turn)
  expectWhole(file)
}, 60_000)

/** Nothing here crashes, so what was saved need not be copied with every flush. */
class PlainFile extends MemoryFile {
  override flush(): void {
    this.flushes++
  }
}
test("the log does not grow without end when every opening ends after two commits", () => {
  const file = new PlainFile()
  const names = Array.from({ length: 2000 }, (_, i) => `/${i}`)
  const change = ({ store, disk }: ReturnType<typeof mounted>, mode: number): void => {
    for (const name of names) expect(store.chmod(ROOT_INO, name, mode)).toBe(0)
    expect(disk.commit()).toBe(0)
  }
  const { store, disk } = mounted(file)
  for (const name of names) store.close(store.open(ROOT_INO, name, NEW, 0o644))
  expect(disk.commit()).toBe(0)
  let longest = 0
  for (let opening = 0; opening < 150; opening++) {
    const volume = mounted(file)
    change(volume, 0o600)
    while (volume.disk.step());
    change(volume, 0o644)
    longest = Math.max(longest, volume.disk.log.segments.length)
  }
  // More than 25 MiB were written.
  expect([longest > 16, longest < 24]).toEqual([true, true])
}, 60_000)
