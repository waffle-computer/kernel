/** A read of a neighbour must not use up the disk Worker's retries on behalf of a good file. */
import { afterAll, beforeAll, expect, test } from "bun:test"
import { Errno, newStat, OpenFlag } from "../../../kernel/tables/files.ts"
import { hashOf } from "../../../kernel/tables/name-hash.ts"
import {
  FileState,
  Head,
  LOAD_HASH,
  LoadField,
  LoadState,
  PAGE,
} from "../../../kernel/tables/store.ts"
import { fileState } from "../../../store/disk/disk-hold.ts"
import { runDisk } from "../../../store/disk/disk-loop.ts"
import { Item } from "../../../store/disk/items.ts"
import { linksBehind, type SavedLink } from "../../../store/disk/saved-names.ts"
import type { Tree } from "../../../store/disk/tree.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { EndingFile } from "../ending-file.ts"
import { MemoryFile } from "../memory-file.ts"
import { DISK, mounted } from "../mounted.ts"

await chooseForFile(afterAll)
const SIZES = { inodes: 8192, pages: 512 }
const NAMES = SIZES.inodes + 1000
const GOOD = 40
const LOAD = Head.LOADS + LoadField.WORDS
const saved = new MemoryFile()

// A smaller tree can stay entirely in the reader's cache after a mount.
beforeAll(() => {
  const { store, disk } = mounted(saved, { ...SIZES, inodes: 16384 })
  expect(store.mkdir("/large", 0o755)).toBe(0)
  for (let i = 0; i < NAMES; i++) {
    const fd = store.open(`/large/${i}`, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
    expect(store.close(fd)).toBe(0)
  }
  expect(store.sync()).toBe(0)
  const { checkpoints } = disk
  disk.checkpointAt = 0
  while (disk.checkpoints === checkpoints) disk.step()
  disk.checkpointAt = Infinity
  // Move both root records past the checkpoint.
  for (let i = 0; i < 8; i++) {
    expect(store.chmod("/large/0", 0o600 + (i % 2))).toBe(0)
    expect(store.sync()).toBe(0)
  }
})

function leaf(tree: Tree, directory: number, link: SavedLink, item: number): number {
  const name = item === Item.NAME
  expect(tree.find(name ? directory : link.file, item, name ? link.cookie : 0)).toBe(true)
  let block = 0
  tree.each((node) => {
    if (node.words === tree.words) block = node.block
  })
  expect(block).toBeGreaterThan(0)
  return block
}

function* ask(w: Int32Array, row: number, link: SavedLink, expected: number): Generator<void> {
  w.set([row, LOAD_HASH, hashOf(link.name, link.length)], LOAD + LoadField.INODE)
  Atomics.store(w, LOAD + LoadField.STATE, LoadState.ASKED)
  while (w[LOAD + LoadField.STATE] === LoadState.ASKED) yield
  expect(w[LOAD + LoadField.ERRNO]).toBe(expected)
}

async function readAcross(item: number, ends: boolean): Promise<void> {
  const file = new EndingFile(new MemoryFile(saved))
  const { store, disk } = mounted(file, SIZES)
  disk.checkpointAt = Infinity
  const { w, at } = store
  const stat = newStat()
  expect(store.stat("/large/0", true, stat)).toBe(0)
  expect(store.stat("/large", true, stat)).toBe(0)
  const { tree } = disk.index
  const links = linksBehind(disk.index, stat.ino, 0, Infinity)
  expect(links.length).toBe(NAMES)
  let first = NAMES / 2
  const block = leaf(tree, stat.ino, links[first]!, item)
  while (leaf(tree, stat.ino, links[first - 1]!, item) === block) first--
  expect(leaf(tree, stat.ino, links[first + 1]!, item)).toBe(block)
  tree.trim(0)
  tree.trim(0)
  const offset = block * PAGE
  if (ends) file.unreadable = offset
  else file.memory.write(new Uint8Array(PAGE), { at: offset })
  let reads = 0
  const read = file.read.bind(file)
  file.read = (into, options) => {
    if (options.at === offset && into.length === PAGE) reads++
    return read(into, options)
  }
  function* program(): Generator<void> {
    const before = file.reopened
    expect(store.mkdir("/kept", 0o755)).toBe(0)
    for (let i = first - GOOD; i < first; i++) yield* ask(w, stat.row, links[i]!, 0)
    expect(file.reopened - before).toBe(ends ? 1 : 0)
    if (!ends) expect(reads).toBe(1)
    yield* ask(w, stat.row, links[first]!, -Errno.IO)
    yield* ask(w, stat.row, links[first + 1]!, -Errno.IO)
    yield* ask(w, stat.row, links[first - GOOD - 1]!, 0)
    const ticket = store.askSync()
    while (Atomics.load(w, Head.SYNC_DONE) - ticket < 0) yield
    expect(store.waitSync(ticket)).toBe(0)
    expect(fileState(w)).toBe(FileState.OPEN)
  }
  const steps = program()
  const finished = new Error("the program finished")
  try {
    await runDisk({
      w,
      at,
      owner: DISK,
      disk,
      file,
      sleep: () => {
        if (steps.next().done) throw finished
      },
      takeLock: async () => {},
      giveLockBack: async () => {},
    })
  } catch (error) {
    if (error !== finished) throw error
  }
  const reopened = mounted(
    file.memory.crashed(() => false),
    SIZES,
  )
  expect(reopened.store.stat("/kept", true, newStat())).toBe(0)
}

for (const [what, item] of [
  ["names", Item.NAME],
  ["files", Item.INODE],
] as const) {
  test(`a leaf of ${what} ends the handle during read-ahead only once`, () =>
    readAcross(item, true))
  test(`a damaged leaf of ${what} stops read-ahead without losing the handle`, () =>
    readAcross(item, false))
}
