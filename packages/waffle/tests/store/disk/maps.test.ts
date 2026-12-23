import { expect, test } from "bun:test"
import { check, checkDisk } from "../check.ts"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import {
  DIRECT_PAGES,
  Head,
  LoadField,
  LoadState,
  layoutOf,
  PAGE,
  PAGE_WORDS,
  type StoreSizes as Sizes,
  SharedStore,
  StoreErrno as Errno,
  newStat,
  OpenFlag,
  ROOT_INO,
} from "../../kernel/core.ts"
import { openVolume } from "../../../store/disk/volume.ts"
import { MemoryFile } from "../memory-file.ts"

const SIZES: Sizes = { inodes: 512, dentries: 1024, handles: 16, pages: 256 }
const OLD = OpenFlag.WRITE | OpenFlag.READ
const NEW = OpenFlag.CREAT | OLD
interface Volume {
  store: SharedStore
  disk: SharedDisk
  file: MemoryFile
}
function volume(file = new MemoryFile(), sizes = SIZES): Volume {
  const at = layoutOf(sizes)
  const memory = new SharedArrayBuffer(at.bytes)
  const disk = openVolume(memory, at, 9, file)
  const store = new SharedStore(memory, at, 1)
  store.onSync = () => disk.commit()
  store.loader = disk.loader
  return { store, disk, file }
}
const again = ({ file }: Volume, sizes = SIZES): Volume =>
  volume(
    file.crashed(() => false),
    sizes,
  )
function random(seed: number): (below: number) => number {
  let x = seed
  return (below) => {
    x = (Math.imul(x ^ (x >>> 15), 0x2c1b3c6d) + 0x9e3779b9) | 0
    return ((((x ^ (x >>> 13)) >>> 0) / 2 ** 32) * below) | 0
  }
}
function whole({ store, disk }: Volume): void {
  expect(check(store)).toEqual([])
  expect(checkDisk(store, disk)).toEqual([])
}

test("more files with maps than there are pages in memory can be made, mounted and read", () => {
  const files = 400
  const pages = DIRECT_PAGES + 2
  const first = volume()
  const value = (i: number): Uint8Array => new Uint8Array(pages * PAGE).fill(i % 251)
  for (let i = 0; i < files; i++) {
    const h = first.store.open(ROOT_INO, `/f${i}`, NEW, 0o644)
    expect(first.store.write(h, value(i), 0)).toBe(pages * PAGE)
    first.store.close(h)
  }
  expect(first.store.sync()).toBe(0)
  whole(first)
  for (const opened of [first, again(first)]) {
    const into = new Uint8Array(pages * PAGE)
    for (let i = 0; i < files; i++) {
      const h = opened.store.open(ROOT_INO, `/f${i}`, OLD, 0)
      expect(opened.store.read(h, into, 0)).toBe(into.length)
      expect(Buffer.compare(into, value(i))).toBe(0)
      opened.store.close(h)
    }
    whole(opened)
  }
})

/** Three kinds of map pages, with little memory. */
const MOST = (DIRECT_PAGES + PAGE_WORDS * 3 + 5) * PAGE
class Model {
  bytes = new Uint8Array(MOST)
  size = 0
  constructor(from?: Model) {
    if (from) Object.assign(this, { bytes: from.bytes.slice(), size: from.size })
  }
  write(at: number, value: number, length: number): void {
    this.bytes.fill(value, at, at + length)
    this.size = Math.max(this.size, at + length)
  }
  truncate(size: number): void {
    if (size < this.size) this.bytes.fill(0, size, this.size)
    this.size = size
  }
}
function same(store: SharedStore, h: number, model: Model, at: number, length: number): void {
  const into = new Uint8Array(length)
  const n = store.read(h, into, at)
  expect(n).toBe(Math.max(0, Math.min(length, model.size - at)))
  expect(Buffer.compare(into.subarray(0, n), model.bytes.subarray(at, at + n))).toBe(0)
}

test.each([1, 2, 3, 4, 5, 6])(
  "a large file whose maps come and go stays right, seed %d",
  (seed) => {
    const r = random(seed)
    let now = volume()
    let h = now.store.open(ROOT_INO, "/large", NEW, 0o644)
    let model = new Model()
    now.disk.checkpointAt = 1 << 15
    for (let step = 0; step < 250; step++) {
      const at = r(MOST - 5 * PAGE)
      const what = r(20)
      if (what < 8) {
        const aligned = r(2) === 0
        const from = aligned ? at - (at % PAGE) : at
        const length = aligned ? (1 + r(4)) * PAGE : 1 + r(2 * PAGE)
        expect(now.store.write(h, new Uint8Array(length).fill(1 + (step % 250)), from)).toBe(length)
        model.write(from, 1 + (step % 250), length)
      } else if (what < 11) {
        // Often near its end, so that what is cut off lies in one map.
        const size = r(3) === 0 ? at : Math.max(0, model.size - r(300 * PAGE))
        expect(now.store.truncate(h, size)).toBe(0)
        model.truncate(size)
      } else if (what < 15) same(now.store, h, model, at, 1 + r(20 * PAGE))
      else if (what < 18) expect(now.store.sync()).toBe(0)
      else if (what === 18) now.disk.step()
      else {
        expect(now.store.sync()).toBe(0)
        now = again(now)
        now.disk.checkpointAt = 1 << 15
        model = new Model(model)
        h = now.store.open(ROOT_INO, "/large", OLD, 0)
      }
      if (step % 25 === 0) expect(check(now.store)).toEqual([])
    }
    same(now.store, h, model, 0, MOST)
    expect(now.store.sync()).toBe(0)
    whole(now)
  },
  60_000,
)

test("a map that is needed in the middle of a commit does not bring back what was cut off", () => {
  const first = volume()
  const pages = 600
  let h = first.store.open(ROOT_INO, "/cut", NEW, 0o644)
  expect(first.store.write(h, new Uint8Array(pages * PAGE).fill(7), 0)).toBe(pages * PAGE)
  expect(first.store.sync()).toBe(0)
  const { store, disk } = again(first)
  h = store.open(ROOT_INO, "/cut", OLD, 0)
  expect(store.truncate(h, (DIRECT_PAGES + 3) * PAGE)).toBe(0)
  expect(store.truncate(h, pages * PAGE)).toBe(0)
  const other = store.open(ROOT_INO, "/other", NEW, 0o644)
  expect(store.write(other, new Uint8Array(5 * PAGE).fill(1), 0)).toBe(5 * PAGE)
  // Another Worker waits for a page of it, and gets it between two pieces of the commit.
  const asked = newStat()
  expect(store.fstat(h, asked)).toBe(0)
  const request = Head.LOADS + 3 * LoadField.WORDS
  store.w.set([asked.row, 500, 1], request + LoadField.INODE)
  Atomics.store(store.w, request + LoadField.STATE, LoadState.ASKED)
  expect(store.sync()).toBe(0)
  expect(store.w[request + LoadField.STATE]).toBe(LoadState.DONE)
  const into = new Uint8Array(pages * PAGE)
  expect(store.read(h, into, 0)).toBe(into.length)
  expect(into.findIndex((byte) => byte !== 7)).toBe((DIRECT_PAGES + 3) * PAGE)
  expect(into.lastIndexOf(7)).toBe((DIRECT_PAGES + 3) * PAGE - 1)
})

test("symbolic links take no page, whatever they say", () => {
  const sizes: Sizes = { ...SIZES, dentries: 4096, pages: 64 }
  const first = volume(new MemoryFile(), sizes)
  const texts = Array.from(
    { length: 300 },
    (_, i) => `${"../".repeat(i % 9)}node_modules/.store/p${i}/${"x".repeat(i)}`,
  ).concat("a", "b".repeat(PAGE - 1))
  for (const [i, text] of texts.entries())
    expect(first.store.symlink(text, ROOT_INO, `/l${i}`)).toBe(0)
  expect(first.store.symlink("c".repeat(PAGE), ROOT_INO, "/long")).toBe(-Errno.NAMETOOLONG)
  expect(first.store.sync()).toBe(0)
  for (const opened of [first, again(first, sizes)]) {
    for (const [i, text] of texts.entries())
      expect(opened.store.readlink(ROOT_INO, `/l${i}`)).toBe(text)
    whole(opened)
    expect(opened.store.w[Head.PAGES_LEFT]).toBe(sizes.pages - 1)
    for (const i of texts.keys()) expect(opened.store.unlink(ROOT_INO, `/l${i}`)).toBe(0)
    expect(opened.store.sync()).toBe(0)
    whole(opened)
  }
})

test("a symbolic link that finds no room for its text leaves nothing behind", () => {
  const at = layoutOf({ inodes: 64, dentries: 32, handles: 16, pages: 64 })
  const memory = new SharedArrayBuffer(at.bytes)
  SharedStore.format(memory, at, false)
  const store = new SharedStore(memory, at, 1)
  expect(store.symlink("d".repeat(PAGE - 1), ROOT_INO, "/large")).toBe(-Errno.NOSPC)
  expect(store.symlink("d".repeat(100), ROOT_INO, "/small")).toBe(0)
  expect(store.readlink(ROOT_INO, "/small")).toBe("d".repeat(100))
  expect(check(store)).toEqual([])
})
