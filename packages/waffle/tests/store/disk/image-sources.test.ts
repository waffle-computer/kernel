import { afterAll, expect, test } from "bun:test"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { APART } from "../../../store/disk/flushes.ts"
import { Item } from "../../../store/disk/items.ts"
import { R, readRoot } from "../../../store/disk/root.ts"
import { checkDisk } from "../../kernel/audit/disk.ts"
import { check } from "../../kernel/audit/store.ts"
import { Head, PAGE } from "../../../kernel/tables/store.ts"
import {
  newStat,
  OpenFlag,
  ROOT_INO,
  SOURCE_WORDS,
  Errno as StoreErrno,
} from "../../../kernel/tables/files.ts"
import { NO_PROGRAM } from "../../../kernel/worker/task/unfinished.ts"
import { Core } from "../../kernel/core/builds.ts"
import { programOf } from "../../kernel/core/image.ts"
import { OwnPage } from "../../kernel/core/own-page.ts"
import { diskSide } from "../../kernel/disk-side.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { newWorker, WORKER } from "../../kernel/world.ts"
import { imageFile, pend, sourceOf } from "../elsewhere.ts"
import { MemoryFile } from "../memory-file.ts"
import { mounted, type Mounted, rescued } from "../mounted.ts"
import type { Programs } from "../programs.ts"
import { expectDiskCore, expectPages, expectRemoved, expectSync, putPages } from "./checked.ts"

const core = await chooseForFile(afterAll)
const SIZES = { inodes: 256, pages: 256 }
const OLD = Int32Array.from({ length: SOURCE_WORDS }, (_, i) => i + 1)
const NEW = OLD.map((word) => -word)
const OTHER = OLD.map((word) => 7 * word)
const PREFIX = 16
const BYTES = programOf((PREFIX + 1) * PAGE, 3)
const open = (file: MemoryFile) => ({ ...mounted(file, SIZES), file })
const saved = (file: MemoryFile): MemoryFile => file.crashed(() => false)

function fileAt(store: Programs, path: string, source: Int32Array | undefined, size: number) {
  const stat = newStat()
  expect(store.stat(path, true, stat)).toBe(0)
  expect(stat.ino).toBeGreaterThan(0)
  expect(stat.size).toBe(size)
  expect(sourceOf(store, stat.row)).toEqual(source)
  return stat
}

function checkpoint({ disk, store }: Mounted, turns = 1): void {
  disk.checkpointAt = 0
  while (disk.step()) continue
  for (let i = 0; i < turns; i++) {
    const mode = i % 2 === 0 ? 0o700 : 0o755
    expect(store.chmod("/", mode)).toBe(0)
    expectSync(store)
  }
}

function reopen(tab: ReturnType<typeof open>, tree: boolean) {
  const { file } = tab
  expectSync(tab.store)
  const group = tab.disk.log.group
  if (tree) checkpoint(tab)
  expect(check(tab.store).concat(checkDisk(tab.store, tab.disk))).toEqual([])
  const copy = saved(file)
  const root = readRoot(copy)
  if (!root) throw new Error("missing root record")
  expect(root[R.TREE] !== 0).toBe(tree)
  if (tree) expect(root[R.LOG_GROUP]).toBeGreaterThanOrEqual(group)
  return open(copy)
}

function texts(disk: Mounted["disk"]): number[] {
  const files: number[] = []
  disk.index.tree.scan(ROOT_INO, Item.INODE, 0, (ino, kind) => {
    if (kind === Item.TEXT) files.push(ino)
    return true
  })
  return files
}

function fill({ store, disk }: Mounted, path: string, first: number, bytes = BYTES, source = OLD) {
  const { row, ino } = fileAt(store, path, source, bytes.length)
  const { rust } = new OwnPage(newWorker(store.memory, store.at, WORKER, []))
  for (;;) {
    const next = rust.fill({ row, file: ino, program: NO_PROGRAM, first }, { bytes, source })
    if (next === BLOCK) {
      expect(disk.serveLoads()).toBe(true)
      continue
    }
    rust.over()
    return next
  }
}

function empty(store: Programs, path: string) {
  const fd = store.open(path, OpenFlag.WRITE | OpenFlag.TRUNC, 0)
  expect(fd).toBeGreaterThan(0)
  fileAt(store, path, undefined, 0)
  expect(store.close(fd)).toBe(0)
}

function expectBytes(store: Programs, path: string, bytes: Uint8Array) {
  const fd = store.open(path, OpenFlag.READ, 0)
  expect(fd).toBeGreaterThan(0)
  const read = new Uint8Array(bytes.length).fill(0xff)
  expect(store.read(fd, read, 0)).toBe(bytes.length)
  expect(bytes).toEqual(read)
  expect(store.close(fd)).toBe(0)
}

for (const tree of [false, true]) {
  const where = tree ? "tree" : "log"
  test(`both names recover the changed program source from the ${where}`, () => {
    const file = new MemoryFile()
    const first = open(file)
    const { store } = first
    expect(imageFile(store, "/tool", OLD, PAGE)).toBe(0)
    expect(store.link("/tool", "/mine")).toBe(0)
    expect(imageFile(store, "/other", OTHER, PAGE + 1)).toBe(0)
    expect(store.rename("/other", "/moved")).toBe(0)
    expectSync(store)
    expect(store.chmod("/moved", 0o700)).toBe(0)
    const tab = reopen(first, tree)
    const before = fileAt(tab.store, "/mine", OLD, PAGE)
    expect(before.nlink).toBe(2)
    expect(imageFile(tab.store, "/tool", NEW, 5)).toBe(0)
    const after = reopen(tab, tree)
    for (const name of ["/tool", "/mine"]) {
      const stat = fileAt(after.store, name, NEW, 5)
      expect([stat.ino, stat.nlink]).toEqual([before.ino, 2])
    }
    expect(after.store.stat("/other", true, newStat())).toBe(-StoreErrno.NOENT)
    expect(fileAt(after.store, "/moved", OTHER, PAGE + 1).mode & 0o777).toBe(0o700)
    expect(checkDisk(after.store, after.disk)).toEqual([])
  })

  test.skipIf(core === Core.TYPESCRIPT)(
    `only the final fill clears the source in the ${where}`,
    () => {
      const first = open(new MemoryFile())
      const paths = ["/arrives", "/half", "/emptied", "/removed"]
      for (const path of paths) expect(pend(first.store, path, OLD, BYTES.length)).toBe(0)
      expect(fill(first, "/arrives", 0)).toBe(PREFIX)
      expect(fill(first, "/half", 0)).toBe(PREFIX)
      const partial = reopen(first, tree)
      const { store, disk } = partial
      const files = paths.map((path) => fileAt(store, path, OLD, BYTES.length).ino)
      expect(texts(disk)).toEqual(files.toSorted((a, b) => a - b))
      for (const ino of files.slice(0, 2))
        expect(disk.index.tree.find(ino, Item.BLOCKS, 0)).toBe(true)
      expect(fill(partial, "/arrives", PREFIX)).toBe(0)
      empty(store, "/emptied")
      expectRemoved(store, "/removed")
      const after = reopen(partial, tree)
      const half = fileAt(after.store, "/half", OLD, BYTES.length)
      expect(half.ino).toBe(files[1]!)
      expect(after.disk.index.tree.find(half.ino, Item.BLOCKS, 0)).toBe(true)
      expect(texts(after.disk)).toEqual([half.ino])
      expect(after.store.stat("/removed", true, newStat())).toBe(-StoreErrno.NOENT)
      expect(fileAt(after.store, "/emptied", undefined, 0).ino).toBe(files[2]!)
      expect(fileAt(after.store, "/arrives", undefined, BYTES.length).ino).toBe(files[0]!)
      expectBytes(after.store, "/arrives", BYTES)
    },
  )
}

test("rescuing a missing source record preserves its neighbours", () => {
  const file = new MemoryFile()
  const tab = open(file)
  const { store, disk } = tab
  for (const dir of ["/bad", "/good"]) {
    expect(store.mkdir(dir, 0o755)).toBe(0)
    expect(pend(store, dir + "/tool", OLD, 50)).toBe(0)
  }
  putPages(store, "/bad/other", 3)
  expectSync(store)
  const { ino } = fileAt(store, "/bad/tool", OLD, 50)
  expect(disk.index.tree.remove(ino, Item.TEXT, 0)).toBe(true)
  expect(disk.index.problems()).toEqual([`file ${ino} has 0 words of text, wants ${SOURCE_WORDS}`])
  // Both root records must lead to the tree with the missing item.
  checkpoint(tab, APART + 1)
  const normal = open(saved(file))
  for (const path of ["/bad/tool", "/bad/other"])
    expect(normal.store.stat(path, true, newStat())).toBe(-StoreErrno.IO)
  fileAt(normal.store, "/good/tool", OLD, 50)
  expect(normal.store.rename("/good/tool", "/tool")).toBe(0)
  expectSync(normal.store)
  const moved = open(saved(normal.file))
  fileAt(moved.store, "/tool", OLD, 50)
  expect(moved.store.stat("/good/tool", true, newStat())).toBe(-StoreErrno.NOENT)
  const left = rescued(saved(file), SIZES)
  expectDiskCore(left.disk)
  expect(left.store.stat("/bad/tool", true, newStat())).toBe(-StoreErrno.NOENT)
  expectPages(left.store, "/bad/other", [3])
  fileAt(left.store, "/good/tool", OLD, 50)
})

test("opening with truncation clears a source even when the size is already zero", () => {
  const { store } = open(new MemoryFile())
  for (const size of [0, 2_000_000]) {
    const path = `/pending-${size}`
    // Only an image needs a source when there are no bytes to fetch.
    expect(imageFile(store, path, OLD, size)).toBe(0)
    fileAt(store, path, OLD, size)
    empty(store, path)
  }
  expect(check(store)).toEqual([])
})

test.skipIf(core === Core.TYPESCRIPT)(
  "descriptor truncation clears a renewed image even when its size is already zero",
  () => {
    const tab = open(new MemoryFile())
    const { store } = tab
    for (const size of [0, 2_000_000]) {
      const path = `/updated-${size}`
      // An ordinary open would first bring the bytes. Hold the descriptor across the image change.
      expect(imageFile(store, path, OLD, 0)).toBe(0)
      expect(fill(tab, path, 0, new Uint8Array(0))).toBe(0)
      fileAt(store, path, undefined, 0)
      const fd = store.open(path, OpenFlag.WRITE, 0)
      expect(fd).toBeGreaterThan(0)
      expect(imageFile(store, path, NEW, size)).toBe(0)
      fileAt(store, path, NEW, size)
      expect(store.truncate(fd, 0)).toBe(0)
      fileAt(store, path, undefined, 0)
      expect(store.close(fd)).toBe(0)
    }
    expect(check(store)).toEqual([])
  },
)

test.skipIf(core === Core.TYPESCRIPT)(
  "regrowth after renewal or truncation cannot expose a partial fill",
  () => {
    const tab = open(new MemoryFile())
    const { store } = tab
    for (const path of ["/other", "/emptied"]) {
      expect(imageFile(store, path, OLD, BYTES.length)).toBe(0)
      expect(fill(tab, path, 0)).toBe(PREFIX)
    }
    expectSync(store)
    const prefix = programOf(100, 27)
    expect(imageFile(store, "/other", NEW, prefix.length)).toBe(0)
    expect(fill(tab, "/other", 0, prefix, NEW)).toBe(0)
    empty(store, "/emptied")
    for (const path of ["/other", "/emptied"]) {
      const fd = store.open(path, OpenFlag.WRITE, 0)
      expect(fd).toBeGreaterThan(0)
      expect(store.truncate(fd, BYTES.length)).toBe(0)
      expect(store.close(fd)).toBe(0)
      const expected = new Uint8Array(BYTES.length)
      if (path === "/other") expected.set(prefix)
      expectBytes(store, path, expected)
    }
    expect(check(store)).toEqual([])
  },
)

test("distinct pending sources return with repeatedly evicted names", () => {
  const tab = open(new MemoryFile())
  const { store } = tab
  const dirs = 40
  const perDir = 30
  const files = dirs * perDir
  const side = diskSide(store.memory, store.at)
  const path = (i: number) => `/d${Math.floor(i / perDir)}/f${i}`
  const source = (i: number) => OLD.map((word) => word * (i + 1))
  for (let d = 0; d < dirs; d++) expect(store.mkdir("/d" + d, 0o755)).toBe(0)
  for (let i = 0; i < files; i++) {
    expect(pend(store, path(i), source(i), i + 1)).toBe(0)
    if ((i + 1) % (4 * perDir) !== 0) continue
    expectSync(store)
    while (tab.disk.step()) continue
    side.namesGo(tab.disk)
  }
  const evicted = store.w[Head.NAMES_OUT]!
  for (let i = 0; i < files; i += 7) fileAt(store, path(i), source(i), i + 1)
  expect(store.w[Head.NAMES_OUT]).toBeGreaterThan(evicted)
  const after = reopen(tab, true)
  for (let i = 0; i < files; i += 5) fileAt(after.store, path(i), source(i), i + 1)
  expect(after.store.w[Head.NAMES_OUT]).toBeGreaterThan(0)
  expect(check(after.store).concat(checkDisk(after.store, after.disk))).toEqual([])
})
