import { afterAll, expect, test } from "bun:test"
import { APART } from "../../../store/disk/flushes.ts"
import { Item } from "../../../store/disk/items.ts"
import { R, readRoot } from "../../../store/disk/root.ts"
import { checkDisk } from "../../kernel/audit/disk.ts"
import { check } from "../../kernel/audit/store.ts"
import { newStat, NO_PROGRAM, OpenFlag, PAGE, SOURCE_WORDS, StoreErrno } from "../../kernel/core.ts"
import { Core } from "../../kernel/core/builds.ts"
import { programOf } from "../../kernel/core/image.ts"
import { OwnPage } from "../../kernel/core/own-page.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { newWorker, WORKER } from "../../kernel/world.ts"
import { imageFile, pend, sourceOf } from "../elsewhere.ts"
import { MemoryFile } from "../memory-file.ts"
import { mounted, type Mounted, rescued } from "../mounted.ts"
import type { Programs } from "../programs.ts"
import { expectDiskCore, expectPages, expectSync, putPages } from "./checked.ts"

const core = await chooseForFile(afterAll)
const SIZES = { inodes: 256, pages: 256 }
const OLD = Int32Array.from({ length: SOURCE_WORDS }, (_, i) => i + 1)
const NEW = OLD.map((word) => -word)
const open = (file: MemoryFile): Mounted => mounted(file, SIZES)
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

function reopen(tab: Mounted, file: MemoryFile, tree: boolean): Mounted {
  expectSync(tab.store)
  if (tree) checkpoint(tab)
  expect(check(tab.store).concat(checkDisk(tab.store, tab.disk))).toEqual([])
  const copy = saved(file)
  const root = readRoot(copy)
  if (!root) throw new Error("missing root record")
  expect(root[R.TREE] !== 0).toBe(tree)
  return open(copy)
}

for (const tree of [false, true]) {
  const where = tree ? "tree" : "log"
  test(`both names recover the changed program source from the ${where}`, () => {
    const file = new MemoryFile()
    const { store } = open(file)
    expect(imageFile(store, "/tool", OLD, PAGE)).toBe(0)
    expect(store.link("/tool", "/mine")).toBe(0)
    expectSync(store)
    const copy = saved(file)
    const tab = open(copy)
    const before = fileAt(tab.store, "/mine", OLD, PAGE)
    expect(before.nlink).toBe(2)
    expect(imageFile(tab.store, "/tool", NEW, 5)).toBe(0)
    const after = reopen(tab, copy, tree)
    for (const name of ["/tool", "/mine"]) {
      const stat = fileAt(after.store, name, NEW, 5)
      expect([stat.ino, stat.nlink]).toEqual([before.ino, 2])
    }
    expect(checkDisk(after.store, after.disk)).toEqual([])
  })

  test.skipIf(core === Core.TYPESCRIPT)(
    `only the final fill clears the source in the ${where}`,
    () => {
      const file = new MemoryFile()
      const tab = open(file)
      const { store } = tab
      const bytes = programOf(17 * PAGE, 3)
      expect(pend(store, "/arrives", OLD, bytes.length)).toBe(0)
      const { row, ino } = fileAt(store, "/arrives", OLD, bytes.length)
      const { rust } = new OwnPage(newWorker(store.memory, store.at, WORKER, []))
      const fill = (first: number) => {
        const next = rust.fill(
          { row, file: ino, program: NO_PROGRAM, first },
          { bytes, source: OLD },
        )
        rust.over()
        return next
      }
      expect(fill(0)).toBe(16)
      expectSync(store)
      const partial = open(saved(file))
      expect(fileAt(partial.store, "/arrives", OLD, bytes.length).ino).toBe(ino)
      expect(partial.disk.index.tree.find(ino, Item.TEXT, 0)).toBe(true)
      expect(partial.disk.index.tree.find(ino, Item.BLOCKS, 0)).toBe(true)
      expect(fill(16)).toBe(0)
      const after = reopen(tab, file, tree)
      expect(fileAt(after.store, "/arrives", undefined, bytes.length).ino).toBe(ino)
      expect(after.disk.index.tree.find(ino, Item.TEXT, 0)).toBe(false)
      const fd = after.store.open("/arrives", OpenFlag.READ, 0)
      expect(fd).toBeGreaterThan(0)
      const read = new Uint8Array(bytes.length)
      expect(after.store.read(fd, read, 0)).toBe(bytes.length)
      expect(bytes).toEqual(read)
      expect(after.store.close(fd)).toBe(0)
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
  const left = rescued(saved(file), SIZES)
  expectDiskCore(left.disk)
  expect(left.store.stat("/bad/tool", true, newStat())).toBe(-StoreErrno.NOENT)
  expectPages(left.store, "/bad/other", [3])
  fileAt(left.store, "/good/tool", OLD, 50)
})
