import { afterAll, expect, test } from "bun:test"
import {
  check,
  DIRECT_PAGES,
  PAGE,
  PAGE_WORDS,
  StoreErrno as Errno,
  newStat,
  OpenFlag,
  SOURCE_WORDS,
} from "../../kernel/core.ts"
import type { TreeNode } from "../../../store/disk/node.ts"
import { APART } from "../../../store/disk/flushes.ts"
import { R, readRoots } from "../../../store/disk/root.ts"
import { SEGMENT } from "../../../store/disk/space.ts"
import { badAt } from "../bad-file.ts"
import { pend, sourceOf } from "../elsewhere.ts"
import { mounted, mountedByCore, rescued } from "../mounted.ts"
import type { Programs } from "../programs.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { MemoryFile } from "../memory-file.ts"
import { isContents, isRoot, Recorder } from "../recorder.ts"

/** What programs see when the disk goes wrong while they run. */

await chooseForFile(afterAll)

const SIZES = { inodes: 1024, pages: 256 }
const NEW = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ
const volume = (file: MemoryFile) => mounted(file, SIZES)
function put(store: Programs, path: string, value: number, from = 0): number {
  const h = store.open(path, NEW, 0o644)
  if (h < 0) return h
  const n = store.write(h, new Uint8Array(PAGE).fill(value), from * PAGE)
  store.close(h)
  return n
}
/** What the first byte of a page of a file is, or the error. */
function look(store: Programs, path: string, page = 0): number {
  const h = store.open(path, OpenFlag.READ, 0)
  if (h < 0) return h
  const into = new Uint8Array(PAGE)
  const n = store.read(h, into, page * PAGE)
  store.close(h)
  return n === PAGE ? into[0]! : n
}

test("after a flush that failed nothing more is said to be saved, and the next owner writes the last commit again", () => {
  for (const kept of [0, 1]) {
    const file = new MemoryFile()
    const first = volume(file)
    put(first.store, "/a", 1)
    expect(first.store.sync()).toBe(0)
    put(first.store, "/a", 2)
    // Linux says so once, and then takes what it could not write for written.
    file.flush = () => {
      file.forget()
      throw new Error("input/output error")
    }
    expect(first.store.sync()).toBe(-Errno.IO)
    file.flush = MemoryFile.prototype.flush
    expect(first.store.sync()).toBe(-Errno.IO)
    expect(put(first.store, "/b", 3)).toBe(-Errno.IO)
    expect(look(first.store, "/a")).toBe(2)
    const second = volume(file)
    put(second.store, "/c", 4)
    expect(second.store.sync()).toBe(0)
    const { store } = volume(file.crashed(() => kept === 1))
    expect([look(store, "/a"), look(store, "/b"), look(store, "/c")]).toEqual([2, -Errno.NOENT, 4])
  }
})

test("a root record that a failed flush has forgotten is written again by the next owner", () => {
  const file = new MemoryFile()
  const first = volume(file)
  put(first.store, "/a", 1)
  expect(first.store.sync()).toBe(0)
  const second = volume(file)
  put(second.store, "/b", 2)
  file.flush = () => {
    if (file.flushes > flushes) file.forget()
    if (file.flushes > flushes) throw new Error("input/output error")
    MemoryFile.prototype.flush.call(file)
  }
  const { flushes } = file
  expect(second.store.sync()).toBe(-Errno.IO)
  file.flush = MemoryFile.prototype.flush
  const third = volume(file)
  put(third.store, "/c", 3)
  expect(third.store.sync()).toBe(0)
  const numbers = (from: MemoryFile): number[] => readRoots(from).map((root) => root[R.GENERATION]!)
  expect(numbers(file.crashed(() => false))).toEqual(numbers(file))
})

const ELSEWHERE = new Int32Array(SOURCE_WORDS).fill(4711)
/**
 * A volume with 500 files and one large file, whose tree is on disk and not in memory. `pieces` pages of that one lie far apart.
 * `prepare` can put something else there first.
 */
function withTree(
  pieces = 4,
  prepare = (_: Programs): void => {},
): { file: MemoryFile; nodes: TreeNode[] } {
  const file = new MemoryFile()
  const { store, disk } = volume(file)
  prepare(store)
  expect(store.symlink("file-1", "/link")).toBe(0)
  expect(pend(store, "/elsewhere", ELSEWHERE, 12_345)).toBe(0)
  for (let i = 0; i < 500; i++) {
    expect(put(store, `/file-${i}`, i & 0xff)).toBe(PAGE)
    if (i % 50 === 49) expect(store.sync()).toBe(0)
  }
  for (let i = 0; i < pieces; i++) {
    expect(put(store, "/large", i, DIRECT_PAGES + i * PAGE_WORDS)).toBe(PAGE)
    if (i % 25 === 24) expect(store.sync()).toBe(0)
  }
  expect(store.sync()).toBe(0)
  disk.checkpointAt = 0
  while (disk.checkpoints === 0) disk.step()
  disk.checkpointAt = 1 << 30
  // Until both root records lead to this tree. Not a new file, whose inode would go into the last node.
  for (let i = 0; i <= APART; i++) {
    put(store, "/file-0", 0)
    expect(store.sync()).toBe(0)
  }
  const nodes: TreeNode[] = []
  disk.index.tree.each((node) => void (node.block !== 0 && nodes.push(node)))
  return { file, nodes }
}

test("a damaged node of the tree is noticed by the mount or by whoever needs it, and the volume is left as it is", () => {
  const { file, nodes } = withTree()
  expect(nodes.length).toBeGreaterThan(5)
  const opened = (damaged: MemoryFile): Programs | undefined => {
    try {
      return volume(damaged).store
    } catch (error) {
      expect(String(error)).toContain("damaged")
      return undefined
    }
  }
  let refused = 0
  for (const { block } of nodes) {
    const damaged = file.crashed(() => true)
    damaged.data[block * PAGE + 2000]! ^= 1
    const before = damaged.data.slice()
    const store = opened(damaged)
    if (!store) refused++
    // An error, and never "there is no such file".
    for (let i = 0; store && i < 500; i += 9)
      expect([i & 0xff, -Errno.IO]).toContain(look(store, `/file-${i}`))
    expect(damaged.data.subarray(0, before.length)).toEqual(before)
  }
  expect(refused).toBeGreaterThan(0)
  expect(refused).toBeLessThan(nodes.length)
})

test("what a damaged volume still has can be read, and nothing wrong is", () => {
  const { file, nodes } = withTree()
  const { store: whole } = volume(file)
  // These get their inode back from the log, which does not say where their contents are.
  for (const path of ["/file-7", "/file-250", "/file-499", "/large", "/elsewhere"])
    expect(whole.chmod(path, 0o600)).toBe(0)
  expect(whole.rename("/link", "/renamed")).toBe(0)
  // One page is new, and the others are not.
  expect(put(whole, "/large", 9, DIRECT_PAGES + PAGE_WORDS + 1)).toBe(PAGE)
  expect(whole.sync()).toBe(0)
  const size = newStat()
  const large = DIRECT_PAGES + 3 * PAGE_WORDS
  for (const { block, level } of nodes) {
    const damaged = file.crashed(() => true)
    damaged.data[block * PAGE + 2000]! ^= 1
    const before = damaged.data.slice()
    const { store, missing } = rescued(damaged, SIZES)
    expect(missing.nodes).toBe(1)
    expect(check(store)).toEqual([])
    let found = 0
    for (let i = 0; i < 500; i++) {
      const seen = look(store, `/file-${i}`)
      if (seen !== -Errno.NOENT && seen !== -Errno.IO) expect(seen).toBe(i & 0xff)
      if (seen === (i & 0xff)) found++
    }
    expect(["file-1", -Errno.NOENT]).toContain(store.readlink("/renamed"))
    if (store.stat("/elsewhere", true, size) === 0)
      expect(sourceOf(store, size.row)).toEqual(ELSEWHERE)
    // Names are in the root directory's nodes, all others in one place or another.
    if (level === 0) expect(found).toBeGreaterThan(200)
    if (store.stat("/large", true, size) === 0) {
      for (let i = 0; i < 4; i++)
        expect([i, -Errno.IO]).toContain(look(store, "/large", DIRECT_PAGES + i * PAGE_WORDS))
      expect([0, -Errno.IO]).toContain(look(store, "/large", large - 1))
      expect(look(store, "/large", DIRECT_PAGES + PAGE_WORDS + 1)).toBe(9)
    }
    expect(put(store, "/new", 1)).toBe(-Errno.IO)
    expect(store.sync()).toBe(-Errno.IO)
    expect(damaged.data).toEqual(before)
  }
  expect(look(whole, "/large", large)).toBe(3)
})

test("a log that is damaged in the middle can be read up to there", () => {
  const file = new MemoryFile()
  const { store, disk } = volume(file)
  const starts: number[] = []
  for (let i = 1; i <= 5; i++) {
    starts.push(disk.log.place.segment * SEGMENT + disk.log.place.at)
    put(store, `/f${i}`, i)
    expect(store.sync()).toBe(0)
  }
  file.data[starts[3]! + 40]! ^= 1
  expect(volume(file).disk.loss?.seen).toBe(5)
  const { store: reader, missing } = rescued(file, SIZES)
  expect(missing.isLogCut).toBe(true)
  expect([1, 2, 3, 4, 5].map((i) => look(reader, `/f${i}`))).toEqual([
    1,
    2,
    3,
    -Errno.NOENT,
    -Errno.NOENT,
  ])
})

test("a rescue leaves out the commit that a mount has left out, and says that commits are missing", () => {
  const first = new Recorder()
  const { store } = volume(first)
  put(store, "/a", 1)
  expect(store.sync()).toBe(0)
  const saved = first.steps.length - 1
  put(store, "/b", 2)
  expect(store.sync()).toBe(0)
  put(store, "/a", 3)
  expect(store.sync()).toBe(0)
  const second = new Recorder(first.after((step, write) => step < saved || !isContents(write)))
  const next = volume(second)
  put(next.store, "/c", 4)
  expect(next.store.sync()).toBe(0)
  // Of the second tab nothing has arrived after the record that says what it has left out.
  const told = second.steps.findIndex((writes) =>
    writes.some((write) => isRoot(write) && new Int32Array(write.bytes.buffer)[R.LOST_SEEN]! > 0),
  )
  expect(told).toBeGreaterThan(0)
  const file = second.after((step) => step <= told)
  const { store: reader, missing } = rescued(file, SIZES)
  expect(["/a", "/b", "/c"].map((path) => look(reader, path))).toEqual([1, -Errno.IO, -Errno.NOENT])
  expect(missing.isLogCut).toBe(true)
})

function damagedAt(file: MemoryFile, block: number): MemoryFile {
  file.data[block * PAGE + 2000]! ^= 1
  return file
}
/** A node of the tree that has only places of the large file, the last ones. */
function lastOfLarge({ file, nodes }: ReturnType<typeof withTree>): number {
  const stat = newStat()
  expect(volume(file).store.stat("/large", true, stat)).toBe(0)
  return nodes.filter((node) => node.level === 0).findLast((node) => node.fileAt(0) === stat.ino)!
    .block
}
const HURT = [
  ["damaged", damagedAt],
  ["one that the device cannot read", badAt],
] as const
test.each(HURT)(
  "a node of the tree that is %s hurts only what needs it, until a commit does",
  (_, hurt) => {
    const made = withTree(200)
    const stat = newStat()
    const { store } = volume(hurt(made.file, lastOfLarge(made)))
    expect(look(store, "/large", DIRECT_PAGES)).toBe(0)
    expect(look(store, "/large", DIRECT_PAGES + 199 * PAGE_WORDS)).toBe(-Errno.IO)
    expect(look(store, "/file-3")).toBe(3)
    // This does not need it, so it is still saved.
    put(store, "/file-3", 77)
    expect(store.sync()).toBe(0)
    // And this does. From now on names and what is in memory can be read, and nothing is saved.
    expect(store.unlink("/large")).toBe(0)
    expect(store.sync()).toBe(-Errno.IO)
    expect(store.sync()).toBe(-Errno.IO)
    expect(put(store, "/more", 1)).toBe(-Errno.IO)
    expect(look(store, "/file-3")).toBe(77)
    expect(store.stat("/file-4", true, stat)).toBe(0)
  },
)

test.each(HURT)(
  "what a commit did not change can still be read when it needs a node of the tree that is %s",
  (_, hurt) => {
    const made = withTree(200, (store) => {
      expect(store.mkdir("/folder", 0o755)).toBe(0)
      expect(put(store, "/folder/file", 5)).toBe(PAGE)
    })
    const { store } = volume(hurt(made.file, lastOfLarge(made)))
    put(store, "/file-3", 77)
    expect(store.unlink("/large")).toBe(0)
    expect(store.sync()).toBe(-Errno.IO)
    expect(look(store, "/folder/file")).toBe(5)
    // More than there is room for.
    for (let i = 10; i < 500; i++) expect(look(store, `/file-${i}`)).toBe(i & 0xff)
    // This one could not be written, so it has to stay in memory.
    expect(look(store, "/file-3")).toBe(77)
  },
)

type Tree = ReturnType<typeof withTree>
/**
 * Those of `paths` whose items are the last ones in a node, with the block of the node behind it. `paths` are by the number of the file
 * that has the items.
 */
function endsOf({ nodes }: Tree, paths: ReadonlyMap<number, string>): [string, behind: number][] {
  const leaves = nodes.filter((node) => node.level === 0)
  const ends = leaves.slice(0, -1).flatMap((node, i): [string, number][] => {
    const next = leaves[i + 1]!
    const ino = node.fileAt(node.count - 1)
    const path = paths.get(ino)
    const isOther = next.fileAt(0) !== ino && paths.has(next.fileAt(next.count - 1))
    return path && isOther ? [[path, next.block]] : []
  })
  expect(ends.length).toBeGreaterThan(0)
  return ends
}
const FOLDERS = 100
/** Small files, each in another folder than those beside it in the tree: a folder can only be read with the inodes of all its files. */
function withFolders(isEmpty = false) {
  const paths = new Map<number, string>()
  const stat = newStat()
  const tree = withTree(4, (store) => {
    for (let i = 0; i < FOLDERS; i++) expect(store.mkdir(`/folder-${i}`, 0o755)).toBe(0)
    for (let i = 0; i < 3 * FOLDERS; i++) {
      const path = `/folder-${i % FOLDERS}/file-${i}`
      if (isEmpty) store.close(store.open(path, NEW, 0o644))
      else expect(put(store, path, i & 0xff)).toBe(PAGE)
      expect(store.stat(path, true, stat)).toBe(0)
      paths.set(stat.ino, path)
      if (i % 50 === 49) expect(store.sync()).toBe(0)
    }
  })
  return { file: tree.file, ends: endsOf(tree, paths) }
}
type Hurt = (file: MemoryFile, block: number) => MemoryFile
/** Each of these folders, also when the core in Rust brings its names into memory. */
function canRead({ file, ends }: ReturnType<typeof withFolders>, hurt: Hurt): void {
  for (const [path, behind] of ends)
    for (const mount of [mounted, mountedByCore]) {
      const { store } = mount(hurt(new MemoryFile(file), behind), SIZES)
      expect([path, mount.name, store.stat(path, true, newStat())]).toEqual([path, mount.name, 0])
    }
}
const CHANGES: Record<string, (store: Programs, path: string) => void> = {
  deleted: (store, path) => expect(store.unlink(path)).toBe(0),
  "made empty": (store, path) => {
    const h = store.open(path, OpenFlag.WRITE, 0)
    expect(store.truncate(h, 0)).toBe(0)
    store.close(h)
  },
}
const BESIDE = HURT.flatMap(([name, hurt]) =>
  Object.keys(CHANGES).map((change) => [change, name, hurt] as const),
)
test.each(BESIDE)(
  "a file can be %s although the node of the tree behind it is %s, and the volume still saves",
  (change, _, hurt) => {
    const made = withFolders()
    for (const [path, behind] of made.ends) {
      const file = hurt(new MemoryFile(made.file), behind)
      const { store } = volume(file)
      CHANGES[change]!(store, path)
      expect([path, store.sync()]).toEqual([path, 0])
      expect(store.chmod("/folder-0", 0o700)).toBe(0)
      expect(store.sync()).toBe(0)

      const next = volume(file).store
      const stat = newStat()
      expect(next.stat("/folder-0", true, stat)).toBe(0)
      expect(stat.mode & 0o777).toBe(0o700)
      const found = next.stat(path, true, stat)
      const expected = change === "deleted" ? -Errno.NOENT : 0
      expect([path, found < 0 ? found : stat.size]).toEqual([path, expected])
    }
  },
)

test.each(HURT)(
  "a folder can be read although the node of the tree behind its last file is %s",
  (_, hurt) => canRead(withFolders(true), hurt),
)

/**
 * Folders with one file each. The tree has all files before the folders, so a folder's own names are the last thing that is read of it,
 * and the node behind them has nothing but other folders, which are in other places.
 */
function withNames() {
  const paths = new Map<number, string>()
  const stat = newStat()
  const tree = withTree(4, (store) => {
    for (let i = 0; i < FOLDERS; i++) {
      expect(store.mkdir(`/${i}`, 0o755)).toBe(0)
      store.close(store.open(`/${i}/file`, NEW, 0o644))
    }
    for (let i = 0; i < FOLDERS; i++) {
      expect(store.mkdir(`/${i}/folder`, 0o755)).toBe(0)
      expect(store.rename(`/${i}/file`, `/${i}/folder/file`)).toBe(0)
      expect(store.stat(`/${i}/folder`, true, stat)).toBe(0)
      paths.set(stat.ino, `/${i}/folder/file`)
      if (i % 50 === 49) expect(store.sync()).toBe(0)
    }
  })
  return { file: tree.file, ends: endsOf(tree, paths) }
}
test.each(HURT)(
  "a folder can be read although the node of the tree behind its own names is %s",
  (_, hurt) => canRead(withNames(), hurt),
)
