import { afterAll, expect, test } from "bun:test"
import { check } from "../../kernel/audit/store.ts"
import { checkDisk } from "../../kernel/audit/disk.ts"
import { DISK_OWNER } from "../../../kernel/tables/layout.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { HAS_SOURCE, Head } from "../../../kernel/tables/store.ts"
import { SharedStore } from "../../kernel/core.ts"
import { diskSide } from "../../kernel/disk-side.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { tablesFor } from "../../kernel/world.ts"
import {
  Errno,
  newStat,
  OpenFlag,
  ROOT_INO,
  SOURCE_WORDS,
  type Stat,
} from "../../../kernel/tables/files.ts"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import { Item } from "../../../store/disk/items.ts"
import { rescueVolume } from "../../../store/disk/rescue.ts"
import { APART } from "../../../store/disk/flushes.ts"
import { openVolume } from "../../../store/disk/volume.ts"
import { setSource } from "../elsewhere.ts"
import { MemoryFile } from "../memory-file.ts"

/** Files whose contents are not in the volume, only what they are. The disk is the chosen one, and the store that asks it is in TypeScript. */

await chooseForFile(afterAll)

const NEW = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ
const AT = kernelLayout({ processes: 32, pipes: 16, blocks: 32, rows: 256, pages: 256 })
const DISK = DISK_OWNER + 1
interface Volume {
  store: SharedStore
  disk: SharedDisk
  file: MemoryFile
}
function volume(file = new MemoryFile()): Volume {
  const memory = tablesFor(AT)
  const { make } = diskSide(memory, AT)
  const disk = openVolume(memory, AT, DISK, file, undefined, undefined, make)
  const store = new SharedStore(memory, AT, 1)
  store.onSync = () => disk.commit()
  store.loader = disk.loader
  return { store, disk, file }
}
function isSound({ store, disk }: Volume): void {
  expect(check(store)).toEqual([])
  expect(checkDisk(store, disk)).toEqual([])
}
/** What the next page finds, from the log alone or from the tree. */
function mountedAgain(from: Volume, inTree: boolean): Volume {
  const { store, disk, file } = from
  expect(store.sync()).toBe(0)
  if (inTree) {
    disk.checkpointAt = 0
    while (disk.step()) continue
    expect(store.chmod(ROOT_INO, "/", 0o755)).toBe(0)
    expect(store.sync()).toBe(0)
  }
  isSound(from)
  const after = volume(file.crashed(() => false))
  isSound(after)
  return after
}
const hashOf = (seed: number): Int32Array =>
  Int32Array.from({ length: SOURCE_WORDS }, (_, i) => Math.imul(seed + 1, 0x9e3779b1) ^ (i << 28))
function change(
  store: SharedStore,
  path: string,
  hash: Int32Array | undefined,
  size: number,
): number {
  const h = store.open(ROOT_INO, path, NEW, 0o755)
  if (h < 0) return h
  const errno = setSource(store, h, hash, size)
  store.close(h)
  return errno
}
function statOf(store: SharedStore, path: string): Stat {
  const stat = newStat()
  expect(store.stat(ROOT_INO, path, true, stat)).toBe(0)
  return stat
}
function expectSource(
  store: SharedStore,
  path: string,
  hash: Int32Array | undefined,
  size: number,
): void {
  const stat = statOf(store, path)
  expect([path, stat.size, stat.aux]).toEqual([path, size, hash ? HAS_SOURCE : 0])
  if (hash) expect(stat.source).toEqual(hash)
}
function put(store: SharedStore, path: string, value: number, size: number): void {
  const h = store.open(ROOT_INO, path, NEW, 0o644)
  expect(store.write(h, new Uint8Array(size).fill(value), 0)).toBe(size)
  store.close(h)
}
function look(store: SharedStore, path: string): number {
  const h = store.open(ROOT_INO, path, OpenFlag.READ, 0)
  const into = new Uint8Array(1)
  const n = store.read(h, into, 0)
  store.close(h)
  return n === 1 ? into[0]! : n
}

for (const inTree of [false, true]) {
  const where = inTree ? "tree" : "log"

  test(`a file whose contents are elsewhere still says what they are after a mount from the ${where}, under every name`, () => {
    const first = volume()
    const { store } = first
    const programs = Array.from({ length: 20 }, (_, i) => `/program-${i}`)
    for (const [i, path] of programs.entries())
      expect(change(store, path, hashOf(i), 1_000_000 + i)).toBe(0)
    expect(store.link(ROOT_INO, "/program-3", ROOT_INO, "/mine")).toBe(0)
    expect(store.rename(ROOT_INO, "/program-4", ROOT_INO, "/moved")).toBe(0)
    expect(store.sync()).toBe(0)
    expect(store.chmod(ROOT_INO, "/program-5", 0o700)).toBe(0)
    const after = mountedAgain(first, inTree)
    programs[4] = "/moved"
    for (const [i, path] of programs.entries())
      expectSource(after.store, path, hashOf(i), 1_000_000 + i)
    expectSource(after.store, "/mine", hashOf(3), 1_000_003)
    // An update changes the file, and so all its names. A program that the page has no more stays what it was.
    expect(change(after.store, "/program-3", hashOf(77), 5)).toBe(0)
    const updated = mountedAgain(after, inTree)
    expectSource(updated.store, "/mine", hashOf(77), 5)
    expectSource(updated.store, "/moved", hashOf(4), 1_000_004)
  })

  test(`once the contents are there, the ${where} says nothing else any more`, () => {
    const first = volume()
    const { store } = first
    for (const path of ["/arrives", "/half", "/emptied", "/removed"])
      expect(change(store, path, hashOf(1), 9000)).toBe(0)
    const known = mountedAgain(first, inTree)
    // They come in steps, and a page that ends in between has to bring them again.
    for (const path of ["/arrives", "/half"]) put(known.store, path, 5, 9000)
    expect(known.store.sync()).toBe(0)
    expect(change(known.store, "/arrives", undefined, 9000)).toBe(0)
    expect(change(known.store, "/emptied", undefined, 0)).toBe(0)
    expect(known.store.unlink(ROOT_INO, "/removed")).toBe(0)
    const { store: after, disk } = mountedAgain(known, inTree)
    expectSource(after, "/arrives", undefined, 9000)
    expect(look(after, "/arrives")).toBe(5)
    expectSource(after, "/half", hashOf(1), 9000)
    expectSource(after, "/emptied", undefined, 0)
    const texts: number[] = []
    disk.index.tree.scan(
      ROOT_INO,
      Item.INODE,
      0,
      (file, kind) => (kind === Item.TEXT && texts.push(file), true),
    )
    expect(texts).toEqual([statOf(after, "/half").ino])
  })
}

test("a file that is emptied has its contents here from the same change on", () => {
  const { store } = volume()
  const emptied: Record<string, (path: string) => number> = {
    "/truncated": (path) => store.truncate(store.open(ROOT_INO, path, OpenFlag.WRITE, 0), 0),
    "/opened": (path) =>
      Math.min(0, store.open(ROOT_INO, path, OpenFlag.WRITE | OpenFlag.TRUNC, 0)),
  }
  for (const [path, empty] of Object.entries(emptied)) {
    for (const size of [2_000_000, 0]) {
      expect(change(store, path, hashOf(1), size)).toBe(0)
      expect(empty(path)).toBe(0)
      expectSource(store, path, undefined, 0)
    }
  }
  expect(check(store)).toEqual([])
})

test("what contents are leaves memory with the names, and comes back with them", () => {
  const first = volume()
  const { store } = first
  const pathOf = (i: number): string => `/d${i % 40}/f${i}`
  for (let d = 0; d < 40; d++) expect(store.mkdir(ROOT_INO, `/d${d}`, 0o755)).toBe(0)
  for (let i = 0; i < 1200; i++) {
    expect(change(store, pathOf(i), hashOf(i), i)).toBe(0)
    if (i % 40 === 39) expect(store.sync()).toBe(0)
  }
  for (let i = 0; i < 1200; i += 7) expectSource(store, pathOf(i), hashOf(i), i)
  expect(store.w[Head.NAMES_OUT]).toBeGreaterThan(40)
  isSound(first)
  const { store: after } = mountedAgain(first, true)
  for (let i = 0; i < 1200; i += 5) expectSource(after, pathOf(i), hashOf(i), i)
})

test("a file that does not say what its contents are is damage, and one that says something unknown is not", () => {
  const first = volume()
  const { store, disk } = first
  for (const directory of ["/bad", "/good"]) {
    expect(store.mkdir(ROOT_INO, directory, 0o755)).toBe(0)
    expect(change(store, `${directory}/tool`, hashOf(9), 50)).toBe(0)
  }
  put(store, "/bad/other", 3, 100)
  expect(store.sync()).toBe(0)
  const { ino } = statOf(store, "/bad/tool")
  expect(disk.index.tree.remove(ino, Item.TEXT, 0)).toBe(true)
  expect(disk.index.problems()).toEqual([`file ${ino} has 0 words of text, wants ${SOURCE_WORDS}`])
  disk.checkpointAt = 0
  while (disk.step()) continue
  // Until both root records lead to that tree, a mount takes the one before.
  for (let i = 0; i <= APART; i++) {
    expect(store.chmod(ROOT_INO, "/", i % 2 === 0 ? 0o755 : 0o700)).toBe(0)
    expect(store.sync()).toBe(0)
  }
  const { store: after } = volume(first.file.crashed(() => false))
  expect(after.stat(ROOT_INO, "/bad/tool", true, newStat())).toBe(-Errno.IO)
  expect(after.stat(ROOT_INO, "/bad/other", true, newStat())).toBe(-Errno.IO)
  expectSource(after, "/good/tool", hashOf(9), 50)
  expect(after.rename(ROOT_INO, "/good/tool", ROOT_INO, "/tool")).toBe(0)
  expect(after.sync()).toBe(0)

  // A rescue gives up that file only, and not the others beside it.
  const memory = tablesFor(AT)
  const rescued = rescueVolume(
    memory,
    AT,
    DISK,
    first.file.crashed(() => false),
    diskSide(memory, AT).make,
  )
  const left = new SharedStore(memory, AT, 1)
  left.loader = rescued.disk.loader
  expect(left.stat(ROOT_INO, "/bad/tool", true, newStat())).toBe(-Errno.NOENT)
  expect(look(left, "/bad/other")).toBe(3)
  expectSource(left, "/good/tool", hashOf(9), 50)
})

test("a file that gets other contents, or is emptied, does not show what had come of the ones before when it grows", () => {
  const { store } = volume()
  for (const path of ["/other", "/emptied"]) {
    expect(change(store, path, hashOf(1), 9000)).toBe(0)
    // Some of them have come.
    put(store, path, 5, 8192)
  }
  expect(change(store, "/other", hashOf(2), 100)).toBe(0)
  expect(change(store, "/other", undefined, 100)).toBe(0)
  store.close(store.open(ROOT_INO, "/emptied", OpenFlag.WRITE | OpenFlag.TRUNC, 0))
  for (const path of ["/other", "/emptied"]) {
    const h = store.open(ROOT_INO, path, NEW, 0)
    expect(store.truncate(h, 9000)).toBe(0)
    const into = new Uint8Array(9000).fill(1)
    expect(store.read(h, into, 0)).toBe(9000)
    expect([path, into.every((byte) => byte === 0)]).toEqual([path, true])
    store.close(h)
  }
  expect(check(store)).toEqual([])
})
