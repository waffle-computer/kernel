import { expect, test } from "bun:test"
import { check } from "../src/shared/check.ts"
import { layoutOf, PAGE } from "../src/shared/layout.ts"
import { SharedStore, SIZE_MOST } from "../src/shared/shared-store.ts"
import { Errno, newStat, OpenFlag, ROOT_INO } from "../src/store.ts"

const NEW = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ
function emptyStore(pages = 256, durable = false): SharedStore {
  const at = layoutOf({ inodes: 64, dentries: 256, handles: 32, pages })
  const memory = new SharedArrayBuffer(at.bytes)
  SharedStore.format(memory, at, durable)
  return new SharedStore(memory, at, 1)
}

test("a write or a size past what a file can hold is refused, and hurts no other file", () => {
  const store = emptyStore()
  const other = store.open(ROOT_INO, "/other", NEW, 0o644)
  const pages = 40
  expect(store.write(other, new Uint8Array(pages * PAGE).fill(5), 0)).toBe(pages * PAGE)
  const large = store.open(ROOT_INO, "/large", NEW, 0o644)
  for (const at of [SIZE_MOST, 6 * 2 ** 30, 2 ** 45]) {
    expect(store.write(large, new Uint8Array(10).fill(1), at)).toBe(-Errno.FBIG)
    expect(store.truncate(large, at + 1)).toBe(-Errno.FBIG)
  }
  expect(store.size(large)).toBe(0)
  // What still fits is written, as on Linux.
  expect(store.write(large, new Uint8Array(10).fill(1), SIZE_MOST - 4)).toBe(4)
  expect(store.size(large)).toBe(SIZE_MOST)
  const end = new Uint8Array(10)
  expect(store.read(large, end, SIZE_MOST - 4)).toBe(4)
  expect(end.subarray(0, 4)).toEqual(new Uint8Array(4).fill(1))
  expect(store.truncate(large, 0)).toBe(0)
  const seen = new Uint8Array(pages * PAGE)
  expect(store.read(other, seen, 0)).toBe(seen.length)
  expect(seen.every((byte) => byte === 5)).toBe(true)
  expect(check(store)).toEqual([])
})

test("a name of more than 255 bytes is refused wherever a path has one", () => {
  const store = emptyStore()
  const most = "n".repeat(255)
  const long = `${most}n`
  expect(store.open(ROOT_INO, `/${most}`, NEW, 0o644)).toBeGreaterThan(0)
  expect(store.stat(ROOT_INO, `/${most}`, true, newStat())).toBe(0)
  const calls: Record<string, () => number> = {
    open: () => store.open(ROOT_INO, `/${long}`, NEW, 0o644),
    look: () => store.open(ROOT_INO, `/${long}`, OpenFlag.READ, 0),
    stat: () => store.stat(ROOT_INO, `/${long}`, true, newStat()),
    through: () => store.stat(ROOT_INO, `/${long}/x`, true, newStat()),
    mkdir: () => store.mkdir(ROOT_INO, `/${long}/`, 0o755),
    rmdir: () => store.rmdir(ROOT_INO, `/${long}`),
    unlink: () => store.unlink(ROOT_INO, `/${long}`),
    from: () => store.rename(ROOT_INO, `/${long}`, ROOT_INO, "/x"),
    to: () => store.rename(ROOT_INO, `/${most}`, ROOT_INO, `/${long}`),
    link: () => store.link(ROOT_INO, `/${most}`, ROOT_INO, `/${long}`),
    symlink: () => store.symlink("x", ROOT_INO, `/${long}`),
  }
  for (const [name, call] of Object.entries(calls)) expect([name, call()]).toEqual([name, -Errno.NAMETOOLONG])
  expect(check(store)).toEqual([])
})

for (const durable of [false, true]) test(`opening a file to empty it frees all its pages, however many ${durable ? "the disk lacks" : "there are"}`, () => {
  const pages = 3000
  const store = emptyStore(pages * 3, durable)
  const other = store.open(ROOT_INO, "/other", NEW, 0o644)
  expect(store.write(other, new Uint8Array(PAGE).fill(5), 0)).toBe(PAGE)
  const large = store.open(ROOT_INO, "/large", NEW, 0o644)
  expect(store.write(large, new Uint8Array(pages * PAGE).fill(1), 0)).toBe(pages * PAGE)
  const again = store.open(ROOT_INO, "/large", OpenFlag.WRITE | OpenFlag.TRUNC, 0)
  expect(again).toBeGreaterThan(0)
  expect(store.size(large)).toBe(0)
  expect(check(store)).toEqual([])
  const seen = new Uint8Array(PAGE)
  expect(store.read(other, seen, 0)).toBe(PAGE)
  expect(seen.every((byte) => byte === 5)).toBe(true)
  expect(store.write(again, seen, 0)).toBe(PAGE)
  expect(check(store)).toEqual([])
})
