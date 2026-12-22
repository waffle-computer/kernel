import { expect, test } from "bun:test"
import { check } from "../src/shared/check.ts"
import type { SharedDisk } from "../src/shared/disk.ts"
import { Head, layoutOf, PAGE } from "../src/shared/layout.ts"
import { SharedStore } from "../src/shared/shared-store.ts"
import { openVolume } from "../src/shared/volume.ts"
import { OpenFlag, ROOT_INO } from "../src/store.ts"
import { MemoryFile } from "./memory-file.ts"

test("creating and replacing files goes on when freed inodes and names wait for a commit", () => {
  const at = layoutOf({ inodes: 32, dentries: 64, handles: 16, pages: 64 })
  const memory = new SharedArrayBuffer(at.bytes)
  const disk = openVolume(memory, at, 9, new MemoryFile())
  const store = new SharedStore(memory, at, 1)
  store.onSync = () => disk.commit()
  for (let i = 0; i < 2000; i++) {
    const h = store.open(ROOT_INO, "/new", OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
    expect(h).toBeGreaterThan(0)
    expect(store.write(h, new Uint8Array(100).fill(i), 0)).toBe(100)
    expect(store.close(h)).toBe(0)
    expect(store.rename(ROOT_INO, "/new", ROOT_INO, `/kept-${i % 3}`)).toBe(0)
  }
  expect(check(store)).toEqual([])
  // Without a commit the table really is too small for this.
  expect(disk.commits).toBeGreaterThan(10)
})

test("a full inode table is still an error when nothing waits for a commit", () => {
  const at = layoutOf({ inodes: 32, dentries: 64, handles: 16, pages: 64 })
  const memory = new SharedArrayBuffer(at.bytes)
  SharedStore.format(memory, at, false)
  const store = new SharedStore(memory, at, 1)
  let made = 0
  while (store.mkdir(ROOT_INO, `/d${made}`, 0o755) === 0) made++
  expect(made).toBe(30)
  expect(check(store)).toEqual([])
})

const PAGES = 64
/** Pages that a program with many unsaved ones leaves free: four so that one on disk can always come in, and four for others. */
const LEFT_BY_BUSY = 8
/** A volume with so few pages that files push each other out. A call that fetches without end fails. */
function crowded(pages = PAGES): { store: SharedStore; disk: SharedDisk; commits: () => number; loads: () => number; write: (path: string, pages: number, value: number) => number } {
  const at = layoutOf({ inodes: 64, dentries: 64, handles: 16, pages })
  const memory = new SharedArrayBuffer(at.bytes)
  const disk = openVolume(memory, at, 9, new MemoryFile())
  const store = new SharedStore(memory, at, 1)
  store.onSync = () => disk.commit()
  let loads = 0
  store.loader = {
    load: (ino, first, count) => {
      if (++loads > 1000) throw new Error(`still fetching page ${first}`)
      return disk.load(ino, first, count)
    },
  }
  const write = (path: string, pages: number, value: number): number => {
    const h = store.open(ROOT_INO, path, OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ, 0o644)
    expect(store.write(h, new Uint8Array(pages * PAGE).fill(value), 0)).toBe(pages * PAGE)
    return h
  }
  return { store, disk, commits: () => disk.commits, loads: () => loads, write }
}

test("a read ends when unsaved pages leave too little room for all of it", () => {
  const { store, commits, write } = crowded()
  const big = write("/big", 40, 1)
  store.sync()
  write("/other", 20, 2)
  store.sync()
  write("/unsaved", 28, 3)
  const before = commits()
  const into = new Uint8Array(40 * PAGE + 1)
  expect(store.read(big, into, 0)).toBe(40 * PAGE)
  expect(into.subarray(0, 40 * PAGE).every((b) => b === 1)).toBe(true)
  // It did not need a commit: the pages came one after another.
  expect(commits()).toBe(before)
  expect(check(store)).toEqual([])
})

test("a write across two pages on disk ends when unsaved pages take all the room that changes may have", () => {
  const { store, commits, loads, write } = crowded()
  const two = write("/two", 2, 1)
  write("/filler", 60, 2)
  store.sync()
  const before = commits()
  const unsaved = write("/unsaved", 1, 3)
  const page = new Uint8Array(PAGE).fill(3)
  for (let i = 1; i < PAGES && store.w[Head.PAGES_LEFT]! > LEFT_BY_BUSY; i++) expect(store.write(unsaved, page, i * PAGE)).toBe(PAGE)
  expect(commits()).toBe(before)
  expect(store.w[Head.PAGES_LEFT]!).toBe(LEFT_BY_BUSY)
  const fetched = loads()
  expect(store.write(two, new Uint8Array(200).fill(4), PAGE - 100)).toBe(200)
  expect(loads()).toBeGreaterThan(fetched)
  const into = new Uint8Array(2 * PAGE)
  expect(store.read(two, into, 0)).toBe(2 * PAGE)
  expect(into.every((b, i) => b === (i >= PAGE - 100 && i < PAGE + 100 ? 4 : 1))).toBe(true)
  expect(check(store)).toEqual([])
})

test("pages in use stay in memory while a program streams far more than fits", () => {
  const { store, disk, loads, write } = crowded(1024)
  const used = write("/used", 4, 1)
  for (let round = 0; round < 60; round++) {
    for (let i = 0; i < 8; i++) expect(store.write(used, new Uint8Array(100).fill(round), (i % 4) * PAGE + i)).toBe(100)
    store.close(write(`/stream-${round % 20}`, 200, round))
    if (round % 3 === 0) expect(store.sync()).toBe(0)
  }
  expect(disk.evicted).toBeGreaterThan(5000)
  expect(loads()).toBe(0)
})

const STREAMED = 4000
test.each([["long", 200], ["short", 1]])("a program that streams with %s writes leaves room for the small changes of others", (_, pages) => {
  const { store, disk, write } = crowded(1024)
  const other = new SharedStore(store.w.buffer as SharedArrayBuffer, store.at, 2)
  other.onSync = () => {
    throw new Error("a small change had to wait")
  }
  const small = write("/small", 1, 1)
  const stream = write("/stream", 1, 1)
  let waits = 0
  store.onSync = () => {
    waits++
    // The busy program found no room. Now another one changes a few pages.
    for (let i = 0; i < 16; i++) expect(other.write(small, new Uint8Array(100), i * PAGE)).toBe(100)
    return disk.commit()
  }
  const bytes = new Uint8Array(pages * PAGE).fill(5)
  for (let at = 0; at < STREAMED; at += pages) expect(store.write(stream, bytes, at * PAGE)).toBe(bytes.length)
  expect(waits).toBeGreaterThan(2)
  expect(check(store)).toEqual([])
})
