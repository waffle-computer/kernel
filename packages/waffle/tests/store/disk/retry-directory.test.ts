/** The device can refuse a read without losing the directory or its room in the cache. */
import { afterAll, expect, test } from "bun:test"
import { listsOf } from "../../kernel/audit/lists.ts"
import { Head } from "../../../kernel/tables/store.ts"
import { Item } from "../../../store/disk/items.ts"
import { HandleLost } from "../../../store/disk/disk-file.ts"
import { newStat, OpenFlag, Errno as StoreErrno } from "../../../kernel/tables/files.ts"
import { diskSide } from "../../kernel/disk-side.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { MemoryFile } from "../memory-file.ts"
import { mounted } from "../mounted.ts"
import type { Programs } from "../programs.ts"

await chooseForFile(afterAll)

const SIZES = { inodes: 512, pages: 256 }
const FOLDER = "/saved"
const CHILDREN = Array.from({ length: 96 }, (_, i) => `directory-${i}`)
const AFTER_DOTS = 2

class Device extends MemoryFile {
  refusing = false
  refused = 0
  isLost = false
  sizes = 0
  override getSize(): number {
    this.sizes++
    if (this.isLost) throw new HandleLost("closed before the read")
    return super.getSize()
  }
  override read(into: Uint8Array, options: { at: number }): number {
    if (!this.refusing) return super.read(into, options)
    this.refused++
    throw new DOMException("read refused", "UnknownError")
  }
}

function saved() {
  const file = new Device()
  const { store, disk } = mounted(file, SIZES)
  expect(store.mkdir(FOLDER, 0o755)).toBe(0)
  for (const child of CHILDREN) expect(store.mkdir(`${FOLDER}/${child}`, 0o755)).toBe(0)
  expect(store.sync()).toBe(0)
  const { checkpoints } = disk
  disk.checkpointAt = 0
  while (disk.checkpoints === checkpoints) disk.step()
  return { file, store, disk }
}

function free(store: Programs) {
  const { w, at } = store
  const { freeInodes, freeDentries, freePages } = listsOf(store, (problem) => {
    throw new Error(problem)
  })
  const pages = at.pages - w[Head.PAGE_HIGH]! + freePages.size
  expect(pages).toBe(w[Head.PAGES_LEFT]!)
  return {
    inodes: at.inodes - w[Head.INODE_HIGH]! + freeInodes.size,
    entries: at.dentries - w[Head.DENTRY_HIGH]! + freeDentries.size,
    pages,
  }
}

test("a refused directory read gives back all rows and pages and can retry on the same open directory", () => {
  const { file, store, disk } = saved()
  const directory = store.open(FOLDER, OpenFlag.READ | OpenFlag.DIRECTORY, 0)
  expect(directory).toBeGreaterThan(0)
  const seen: string[] = []
  const read = (): number => store.readdir(directory, AFTER_DOTS, (name) => seen.push(name) > 0)
  const side = diskSide(store.memory, store.at)
  side.namesGo(disk)
  // Tree nodes that were used recently have a second chance.
  disk.index.tree.trim(0)
  disk.index.tree.trim(0)
  const before = free(store)
  file.refusing = true
  expect(read()).toBe(-StoreErrno.IO)
  expect(file.refused).toBeGreaterThan(0)
  expect(seen).toEqual([])
  expect(free(store)).toEqual(before)
  file.refusing = false
  expect(read()).toBe(0)
  expect(seen).toEqual(CHILDREN)
  // Let the same cache give up the names it has just read. The directory is still open.
  side.namesGo(disk)
  expect(free(store)).toEqual(before)
  expect(store.close(directory)).toBe(0)
})

for (const [what, lostBefore, losses] of [
  ["an open handle ends once during a hash lookup", false, 1],
  ["an open handle ends twice during a hash lookup", false, 2],
  ["a handle lost during a save does not count against the next lookup", true, 1],
] as const)
  test(what, () => {
    const { file } = saved()
    const { store, disk } = mounted(file, { ...SIZES, inodes: 64 })
    const stat = newStat()
    expect(store.stat(`${FOLDER}/${CHILDREN[0]}`, true, stat)).toBe(0)
    if (lostBefore) {
      expect(store.chmod(FOLDER, 0o700)).toBe(0)
      const flush = file.flush.bind(file)
      file.flush = () => {
        file.isLost = true
        throw new HandleLost("closed during the save")
      }
      disk.save(true)
      file.flush = flush
      expect(file.isLost).toBe(true)
    }
    const before = file.sizes
    const { tree } = disk.index
    const scan = tree.scanFile.bind(tree)
    let reopened = 0
    let endedDuringRead = 0
    tree.scanFile = (fileId, kind, arg, visit) => {
      if (kind === Item.NAME && file.isLost) throw new HandleLost("already closed")
      if (kind === Item.NAME && endedDuringRead < losses) {
        endedDuringRead++
        file.isLost = true
        throw new HandleLost("closed during the name read")
      }
      scan(fileId, kind, arg, visit)
    }
    store.onLoad = () => {
      try {
        disk.serveLoads()
      } catch (error) {
        if (!(error instanceof HandleLost)) throw error
        expect(file.isLost).toBe(true)
        if (!lostBefore) expect(file.sizes - before).toBe(reopened)
        file.isLost = false
        reopened++
      }
    }
    const path = `${FOLDER}/${CHILDREN.at(-1)}`
    expect(store.stat(path, true, stat)).toBe(losses === 1 ? 0 : -StoreErrno.IO)
    expect(endedDuringRead).toBe(losses)
    expect(reopened).toBe(losses + Number(lostBefore))
    expect(store.stat(path, true, stat)).toBe(0)
    free(store)
  })
