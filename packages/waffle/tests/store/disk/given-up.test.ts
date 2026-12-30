import { afterAll, expect, test } from "bun:test"
import { checkDisk } from "../../kernel/audit/disk.ts"
import { PAGE } from "../../../kernel/tables/store.ts"
import { Errno, newStat, OpenFlag } from "../../../kernel/tables/files.ts"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import { HandleLost } from "../../../store/disk/disk-file.ts"
import { APART } from "../../../store/disk/flushes.ts"
import { SEGMENT } from "../../../store/disk/space.ts"
import { MemoryFile, SECTOR } from "../memory-file.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { mounted } from "../mounted.ts"
import type { Programs } from "../programs.ts"

await chooseForFile(afterAll)

/**
 * A commit that did not get into the log goes into the next group together with later changes. That group can name a
 * block and give it up itself. The block is free some flushes after the group is saved, although the last group in the
 * log can still name it then.
 */
const SIZES = { inodes: 256, pages: 1024 }
/** Pages of `/a` and `/b`. With `/fill`, they take the whole first segment. What `/b` gives up is worth filling again. */
const [A, B] = [3, 80]
const FILL = SEGMENT / PAGE - 2 - A - B
/** Pages of `/c`: more than what is free behind the last contents. */
const C = SEGMENT / PAGE
interface Volume {
  store: Programs
  disk: SharedDisk
  file: MemoryFile
}
function volume(file: MemoryFile): Volume {
  const { store, disk } = mounted(file, SIZES)
  return { store, disk, file }
}
function put(store: Programs, path: string, value: number, pages: number): void {
  const h = store.open(path, OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ, 0o644)
  expect(h).toBeGreaterThan(0)
  expect(store.write(h, new Uint8Array(pages * PAGE).fill(value), 0)).toBe(pages * PAGE)
  store.close(h)
}
const pages = (count: number, value: number): number[] => Array.from({ length: count }, () => value)
/** The value of each page of a file. */
function pagesOf(store: Programs, path: string): number[] {
  const h = store.open(path, OpenFlag.READ, 0)
  if (h < 0) return [h]
  const into = new Uint8Array(C * PAGE)
  const count = store.read(h, into, 0) / PAGE
  expect(count).toBeGreaterThanOrEqual(0)
  expect(Number.isInteger(count)).toBe(true)
  store.close(h)
  return Array.from({ length: count }, (_, i) => {
    const page = into.subarray(i * PAGE, (i + 1) * PAGE)
    return page.every((b) => b === page[0]) ? page[0]! : NaN
  })
}
function inodeOf(store: Programs, path: string): number {
  const stat = newStat()
  expect(store.stat(path, true, stat)).toBe(0)
  return stat.ino
}
const logAt = ({ log }: SharedDisk): number => log.place.segment * SEGMENT + log.place.at

/** How the next change gives up what the refused commit wrote for `/b`, and what `/b` is after that. */
const AGAIN = "the pages are written again"
const WAYS: Record<string, { giveUp(store: Programs): void; left: number[] }> = {
  "the file is deleted": {
    giveUp: (store) => expect(store.unlink("/b")).toBe(0),
    left: [-Errno.NOENT],
  },
  "the file is cut": {
    giveUp: (store) => {
      const h = store.open("/b", OpenFlag.WRITE, 0)
      expect(h).toBeGreaterThan(0)
      expect(store.truncate(h, PAGE)).toBe(0)
      store.close(h)
    },
    left: pages(1, 2),
  },
  [AGAIN]: { giveUp: (store) => put(store, "/b", 3, B), left: pages(B, 3) },
}
/** What kept the commit out of the log, after its contents were written. */
const Trouble = {
  ROOT: "the disk refused the root record",
  CHUNK: "the disk refused the commit",
  ENDED: "the open file ended",
} as const
type Trouble = (typeof Trouble)[keyof typeof Trouble]
const PLACES = 2 * PAGE

/** `/a` is saved. The contents of `/b` were written, but not what would have saved them. Then one group saved both that and what gave them up. */
function gaveUp(
  trouble: Trouble,
  giveUp: (store: Programs) => void,
): Volume & { before: number[]; blocks: number[] } {
  const file = new MemoryFile()
  const first = volume(file)
  put(first.store, "/a", 1, A)
  put(first.store, "/fill", 5, FILL)
  expect(first.store.sync()).toBe(0)
  // The second commit of an owner writes the root record again, after its contents.
  const it = volume(file)
  const { store, disk } = it
  expect(store.chmod("/a", 0o600)).toBe(0)
  expect(store.sync()).toBe(0)
  put(store, "/b", 2, B)
  const chunkAt = logAt(disk)
  file.write = (from, options) => {
    const isIt = trouble === Trouble.ROOT ? options.at < PLACES : options.at === chunkAt
    if (isIt && trouble === Trouble.ENDED) throw new HandleLost("ended")
    if (isIt) throw new DOMException("no more room", "QuotaExceededError")
    return MemoryFile.prototype.write.call(file, from, options)
  }
  disk.save()
  file.write = MemoryFile.prototype.write
  const ino = inodeOf(store, "/b")
  const before = Array.from({ length: B }, (_, i) => disk.index.blockOf(ino, i))
  expect(holding(file, before, 2)).toEqual(before)
  const { group } = disk.log
  if (trouble === Trouble.ENDED) expect(disk.isStillMine()).toBe(true)
  giveUp(store)
  expect(store.sync()).toBe(0)
  expect(disk.log.group).toBe(group + 1)
  return {
    ...it,
    before,
    blocks: before.filter((block, i) => disk.index.blockOf(ino, i) !== block),
  }
}
/** Which of the blocks hold only this value. */
const holding = (file: MemoryFile, blocks: number[], value: number): number[] =>
  blocks.filter((block) => file.bytesAt(block * PAGE, PAGE).every((b) => b === value))

/** So many flushes without a new commit that nothing is held back any more. */
function flushes({ disk }: Volume): void {
  for (let i = 0; i <= APART; i++) {
    expect(disk.isStillMine()).toBe(true)
    disk.save()
  }
}

/** The next owner writes `/c`, and the power goes before that is saved. */
function crashesOf({ store, disk, file }: Volume): MemoryFile[] {
  const chunkAt = logAt(disk)
  const isChunk = (sector: number): boolean =>
    sector * SECTOR >= chunkAt && sector * SECTOR < chunkAt + PAGE
  put(store, "/c", 4, C)
  const crashes: MemoryFile[] = []
  file.flush = () => {
    // Everything arrived but the commit, then only its contents, then nothing.
    crashes.push(file.crashed((sector) => !isChunk(sector)))
    crashes.push(file.crashed((sector) => sector * SECTOR >= PLACES && !isChunk(sector)))
    crashes.push(file.crashed(() => false))
    MemoryFile.prototype.flush.call(file)
  }
  expect(store.sync()).toBe(0)
  file.flush = MemoryFile.prototype.flush
  expect(pagesOf(volume(file.crashed(() => false)).store, "/c")).toEqual(pages(C, 4))
  return crashes
}

const CASES = Object.values(Trouble)
  .flatMap((trouble) =>
    Object.entries(WAYS).map(([way, { giveUp, left }]) => ({ trouble, way, giveUp, left })),
  )
  // On a disk that refuses, a write that needs a page first asks for another try. Here that one goes through and saves the old page.
  .filter(({ trouble, way }) => trouble === Trouble.ENDED || way !== AGAIN)

for (const { trouble, way, giveUp, left } of CASES) {
  test(`the next owner may use a block that the last group gives up itself: ${trouble}, then ${way}`, () => {
    const { file, blocks } = gaveUp(trouble, giveUp)
    expect(blocks.length).toBeGreaterThan(0)
    const next = volume(file)
    flushes(next)
    const crashes = crashesOf(next)
    expect(crashes.some((after) => holding(after, blocks, 4).length === blocks.length)).toBe(true)
    for (const after of crashes) {
      const { store, disk } = volume(after)
      expect([pagesOf(store, "/a"), pagesOf(store, "/b"), pagesOf(store, "/c")]).toEqual([
        pages(A, 1),
        left,
        [-Errno.NOENT],
      ])
      expect(checkDisk(store, disk)).toEqual([])
    }
  })

  test(`the same owner too, and it writes nothing old there when its file ends: ${trouble}, then ${way}`, () => {
    const it = gaveUp(trouble, giveUp)
    const { store, disk, file, blocks } = it
    expect(blocks.length).toBeGreaterThan(0)
    flushes(it)
    const chunkAt = logAt(disk)
    put(store, "/c", 4, C)
    file.write = (from, options) => {
      if (options.at === chunkAt) throw new HandleLost("ended")
      return MemoryFile.prototype.write.call(file, from, options)
    }
    disk.save()
    file.write = MemoryFile.prototype.write
    expect(holding(file, blocks, 4)).toEqual(blocks)
    expect(disk.isStillMine()).toBe(true)
    expect(store.sync()).toBe(0)
    const after = volume(file.crashed(() => false))
    expect([
      pagesOf(after.store, "/a"),
      pagesOf(after.store, "/b"),
      pagesOf(after.store, "/c"),
    ]).toEqual([pages(A, 1), left, pages(C, 4)])
    expect(checkDisk(after.store, after.disk)).toEqual([])
  })
}

test.each(Object.values(Trouble))(
  "a file that was deleted while a program has it open is not given up yet: %s",
  (trouble) => {
    const { file, before, blocks } = gaveUp(trouble, (store) => {
      expect(store.open("/b", OpenFlag.READ, 0)).toBeGreaterThan(0)
      expect(store.unlink("/b")).toBe(0)
    })
    expect(blocks).toEqual([])
    // The next owner lets it go, and may use the blocks once that is saved.
    const next = volume(file)
    for (const after of crashesOf(next)) {
      expect(holding(after, before, 4)).toEqual([])
      const { store, disk } = volume(after)
      expect([pagesOf(store, "/a"), pagesOf(store, "/b"), pagesOf(store, "/c")]).toEqual([
        pages(A, 1),
        [-Errno.NOENT],
        [-Errno.NOENT],
      ])
      expect(checkDisk(store, disk)).toEqual([])
    }
    expect(next.store.unlink("/fill")).toBe(0)
    put(next.store, "/d", 6, C)
    expect(next.store.sync()).toBe(0)
    expect(pagesOf(volume(file.crashed(() => false)).store, "/d")).toEqual(pages(C, 6))
    flushes(next)
    put(next.store, "/e", 7, C)
    expect(next.store.sync()).toBe(0)
    expect(pagesOf(volume(file.crashed(() => false)).store, "/e")).toEqual(pages(C, 7))
    expect(holding(file, before, 6).length + holding(file, before, 7).length).toBeGreaterThan(0)
  },
)
