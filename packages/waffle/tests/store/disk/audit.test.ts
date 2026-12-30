import { afterAll, expect, test } from "bun:test"
import { Making } from "../../../kernel/core/making.ts"
import { check } from "../../kernel/audit/store.ts"
import { checkDisk } from "../../kernel/audit/disk.ts"
import {
  COLD_MAP,
  DIRECT_PAGES,
  Head,
  InodeField as I,
  PAGE,
  PAGE_WORDS,
} from "../../../kernel/tables/store.ts"
import { newStat, OpenFlag } from "../../../kernel/tables/files.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { MemoryFile } from "../memory-file.ts"
import { mounted } from "../mounted.ts"

await chooseForFile(afterAll)

const DIRECT = DIRECT_PAGES - 1
const NEAR = DIRECT_PAGES + PAGE_WORDS - 1
const FAR = DIRECT_PAGES + 2 * PAGE_WORDS + 3

function savedFile() {
  const { store, disk } = mounted(new MemoryFile(), { inodes: 64, pages: 64 })
  const fd = store.open("/mapped", OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  const info = newStat()
  expect(store.fstat(fd, info)).toBe(0)
  for (const page of [DIRECT, NEAR, FAR])
    expect(store.write(fd, Uint8Array.of(1), page * PAGE)).toBe(1)
  store.close(fd)
  expect(store.sync()).toBe(0)
  expect(check(store)).toEqual([])
  expect(checkDisk(store, disk)).toEqual([])
  return { store, disk, ino: info.row, row: store.at.inode + info.row * I.WORDS }
}

test("the disk audit sees stale block numbers at all three levels of the file map", () => {
  const { store, disk, ino, row } = savedFile()
  const { w, at } = store
  const entries = (word: number): number => {
    expect(w[word]).toBeGreaterThan(0)
    return at.page + w[word]! * PAGE_WORDS
  }
  const slots = new Map([
    [DIRECT, row + I.DIRECT + DIRECT],
    [NEAR, entries(row + I.INDIRECT) + PAGE_WORDS - 1],
    [FAR, entries(entries(row + I.DOUBLE) + 1) + 3],
  ])
  const wrong: string[] = []
  disk.index.eachBlock((_file, index, block) => {
    const slot = slots.get(index)
    if (slot === undefined) return
    w[slot] = -(block + 1)
    wrong.push(`page ${index} of ${ino} is at ${block + 1}, saved at ${block}`)
  })
  expect(wrong).toHaveLength(slots.size)
  expect(checkDisk(store, disk)).toEqual(wrong)

  // A map on disk tells us nothing about the blocks below it.
  w[row + I.INDIRECT] = COLD_MAP
  w[row + I.DOUBLE] = COLD_MAP
  expect(checkDisk(store, disk)).toEqual(wrong.slice(0, 1))
})

test("the store audit recounts links and pages independently of the recorded totals", () => {
  const { store, ino, row } = savedFile()
  const { w } = store
  const free = w[Head.PAGES_LEFT]!
  w[row + I.NLINK]!++
  w[Head.PAGES_LEFT]!++
  expect(check(store)).toEqual([
    `inode ${ino} nlink 2, want 1`,
    `${free + 1} pages left, want ${free}`,
  ])
})

test("the disk audit distinguishes a map past memory from a map still on disk", () => {
  const { store, disk } = mounted(new MemoryFile(), { inodes: 128, pages: 64 })
  const { at, w } = store
  const path = "/m"
  expect(store.mkdir(path, 0o755)).toBe(0)
  expect(store.make({ kind: Making.MOUNT, path, mode: 0o755, pages: 32 })).toBe(0)
  const fd = store.open("/m/file", OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  expect(fd).toBeGreaterThan(0)
  const ino = store.inoOf(fd)
  expect(store.write(fd, Uint8Array.of(1), DIRECT_PAGES * PAGE)).toBe(1)
  expect(store.close(fd)).toBe(0)
  expect(store.sync()).toBe(0)
  const pointer = at.inode + ino * I.WORDS + I.INDIRECT
  expect(w[pointer]).toBeGreaterThan(0)
  expect(disk.memory.places.used).toBe(0)
  expect(checkDisk(store, disk)).toEqual([])

  w[pointer] = COLD_MAP
  expect(checkDisk(store, disk)).toEqual([])
  w[pointer] = Math.ceil((w.length - at.page) / PAGE_WORDS)
  expect(checkDisk(store, disk)).toEqual([`page ${DIRECT_PAGES} of ${ino} is not at place NaN`])
})
