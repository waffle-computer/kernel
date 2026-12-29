import { expect, test } from "bun:test"
import { checkDisk } from "../../kernel/audit/disk.ts"
import {
  Head,
  layoutOf,
  PAGE,
  type StoreSizes as Sizes,
  SharedStore,
  StoreErrno as Errno,
  OpenFlag,
  ROOT_INO,
} from "../../kernel/core.ts"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import { type DiskFile, HandleLost } from "../../../store/disk/disk-file.ts"
import { SEGMENT } from "../../../store/disk/space.ts"
import { openVolume } from "../../../store/disk/volume.ts"
import { MemoryFile } from "../memory-file.ts"

/**
 * A write to the log can throw although all of it is in the file. Its owner doesn't count that commit. Another tab that
 * opens the volume does, and a sync there says that it is saved. The first one must not come back and wipe it.
 */
const SIZES: Sizes = { inodes: 1024, dentries: 2048, handles: 32, pages: 256 }
const CHUNK_MAGIC = 0x4b4e_4843

/** One tab's open file. */
class Opened implements DiskFile {
  isLost = false
  /** What the write of a group's last chunk throws, once, after all of it is in the file. */
  afterGroup: (() => Error) | undefined
  /** What every write throws before anything is in the file. */
  refuses: (() => Error) | undefined
  writes = 0
  constructor(readonly memory: MemoryFile) {}
  private call<T>(work: () => T): T {
    if (this.isLost) throw new HandleLost("ended")
    return work()
  }
  read(into: Uint8Array, options: { at: number }): number {
    return this.call(() => this.memory.read(into, options))
  }
  write(from: Uint8Array, options: { at: number }): number {
    return this.call(() => {
      if (this.refuses) throw this.refuses()
      this.writes++
      const wrote = this.memory.write(from, options)
      const words = new Int32Array(from.slice(0, from.length & -4).buffer)
      const { afterGroup } = this
      if (!afterGroup || words[1] !== CHUNK_MAGIC || words[6] !== 1) return wrote
      this.afterGroup = undefined
      throw afterGroup()
    })
  }
  flush(): void {
    this.call(() => this.memory.flush())
  }
  getSize(): number {
    return this.call(() => this.memory.getSize())
  }
  truncate(size: number): void {
    this.call(() => this.memory.truncate(size))
  }
  close(): void {
    this.isLost = true
  }
}
interface Tab {
  readonly store: SharedStore
  readonly disk: SharedDisk
  readonly file: Opened
}
function tab(memory: MemoryFile, sizes = SIZES): Tab {
  const at = layoutOf(sizes)
  const words = new SharedArrayBuffer(at.bytes)
  const file = new Opened(memory)
  const disk = openVolume(words, at, 9, file)
  const store = new SharedStore(words, at, 1)
  store.onSync = () => disk.commit()
  store.loader = disk.loader
  return { store, disk, file }
}
function put({ store }: Tab, path: string, value: number): void {
  const h = store.open(ROOT_INO, path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  expect(store.write(h, new Uint8Array(PAGE).fill(value), 0)).toBe(PAGE)
  store.close(h)
}
function valueOf({ store }: Tab, path: string): number {
  const h = store.open(ROOT_INO, path, OpenFlag.READ, 0)
  if (h < 0) return h
  const into = new Uint8Array(PAGE)
  store.read(h, into, 0)
  store.close(h)
  return into[0]!
}
const ended = (): Error => new HandleLost("ended")
const full = (): Error => new DOMException("no more room", "QuotaExceededError")
/** What a new tab finds after a power cut, with all that was not flushed and without it. */
const cuts = (memory: MemoryFile): Tab[] =>
  [true, false].map((keeps) => tab(memory.crashed(() => keeps)))

// One commit with little in it fills a block, and a segment has 256. With many names a commit goes on in the next segment.
const BLOCKS = SEGMENT / PAGE
const CASES = [1, BLOCKS - 3, BLOCKS - 2, BLOCKS - 1, BLOCKS].flatMap((commits) =>
  [1, 60].map((files) => [files, commits] as const),
)
/** A tab whose commit is in the file, although it thinks that writing it has failed. */
function threw(
  files: number,
  commits: number,
  error: () => Error,
): { memory: MemoryFile; one: Tab } {
  const memory = new MemoryFile()
  const one = tab(memory)
  for (let i = 1; i <= commits; i++) {
    put(one, "/a", i % 200)
    expect(one.store.sync()).toBe(0)
  }
  for (let i = 0; i < files; i++) put(one, `/new-${i}`, 7)
  one.file.afterGroup = error
  one.disk.save()
  expect(one.file.afterGroup).toBeUndefined()
  one.file.isLost = false
  return { memory, one }
}

test.each(CASES)(
  "%i files that a sync in another tab has called saved stay, after %i commits",
  (files, commits) => {
    const { memory, one } = threw(files, commits, ended)
    const two = tab(memory)
    expect(valueOf(two, "/new-0")).toBe(7)
    expect(two.store.sync()).toBe(0)
    const paths = ["/a", "/new-0", `/new-${files - 1}`]
    for (const after of cuts(memory))
      expect(paths.map((path) => valueOf(after, path))).toEqual([commits % 200, 7, 7])

    expect(one.disk.isStillMine()).toBe(false)
    const next = tab(memory)
    put(next, "/later", 8)
    expect(next.store.sync()).toBe(0)
    for (const after of cuts(memory)) {
      expect(paths.concat("/later").map((path) => valueOf(after, path))).toEqual([
        commits % 200,
        7,
        7,
        8,
      ])
      expect(checkDisk(after.store, after.disk)).toEqual([])
    }
  },
)

test("the same when writing it was refused and more has changed since", () => {
  const { memory, one } = threw(1, 1, full)
  expect(one.store.unlink(ROOT_INO, "/new-0")).toBe(0)
  one.file.refuses = full
  expect(one.disk.commit()).toBeLessThan(0)
  const two = tab(memory)
  expect(valueOf(two, "/new-0")).toBe(7)
  expect(two.store.sync()).toBe(0)
  one.file.refuses = undefined
  expect(one.disk.isStillMine()).toBe(false)
  for (const after of cuts(memory)) expect(valueOf(after, "/new-0")).toBe(7)
})

test("without a sync the other tab has promised nothing, and the first one goes on", () => {
  const { memory, one } = threw(1, 3, ended)
  const two = tab(memory)
  expect(valueOf(two, "/new-0")).toBe(7)
  two.disk.save()
  expect(one.disk.isStillMine()).toBe(true)
  expect(one.store.sync()).toBe(0)
  for (const after of cuts(memory)) expect(valueOf(after, "/new-0")).toBe(7)
})

test("only the first sync of a mount writes something when nothing has changed", () => {
  const memory = new MemoryFile()
  for (const value of [1, 2]) {
    const one = tab(memory)
    put(one, "/a", value)
    expect(one.store.sync()).toBe(0)
  }
  const two = tab(memory)
  two.disk.save()
  const { writes } = two.file
  expect(two.store.sync()).toBe(0)
  expect(two.file.writes).toBe(writes + 1)
  const { flushes } = memory
  for (let i = 0; i < 3; i++) expect(two.store.sync()).toBe(0)
  // Also when the disk Worker is asked all the same.
  expect(two.disk.commit()).toBe(0)
  expect([two.file.writes, memory.flushes]).toEqual([writes + 1, flushes])
  // Also after it has given the file away for a while. What it knows was saved with its own mark there.
  expect(two.disk.isStillMine()).toBe(true)
  expect(two.store.sync()).toBe(0)
  expect(two.file.writes).toBe(writes + 1)
})

test("a sync that cannot write the mark says so, and the next one tries again", () => {
  const memory = new MemoryFile()
  const one = tab(memory)
  put(one, "/a", 1)
  expect(one.store.sync()).toBe(0)
  const two = tab(memory)
  two.disk.save()
  two.file.refuses = full
  expect(two.store.sync()).toBeLessThan(0)
  expect(two.store.sync()).toBeLessThan(0)
  two.file.refuses = undefined
  expect(two.store.sync()).toBe(0)
  expect(one.disk.isStillMine()).toBe(false)
})

test("a tab that only reads writes nothing, also when its tables and pages have no room for all of it", () => {
  const memory = new MemoryFile()
  const one = tab(memory)
  const directories = Array.from({ length: 6 }, (_, d) => `/d${d}`)
  for (const directory of directories) {
    expect(one.store.mkdir(ROOT_INO, directory, 0o755)).toBe(0)
    for (let i = 0; i < 60; i++) put(one, `${directory}/${i}`, 1)
  }
  expect(one.store.sync()).toBe(0)
  const two = tab(memory, { ...SIZES, inodes: 256, dentries: 512 })
  two.disk.save()
  const { writes } = two.file
  for (const directory of directories)
    for (let i = 0; i < 60; i++) expect(valueOf(two, `${directory}/${i}`)).toBe(1)
  // An open file keeps its directory in memory, so at some point there is no room for the next one.
  const opened = directories.map((directory) =>
    two.store.open(ROOT_INO, `${directory}/0`, OpenFlag.READ, 0),
  )
  expect(opened).toContain(-Errno.NOMEM)
  two.disk.save()
  expect(two.file.writes).toBe(writes)
  expect(one.disk.isStillMine()).toBe(true)
})

test("while the mark of a sync is refused, no later save says that all is well", () => {
  for (const refusals of [1, 3]) {
    const { memory, one } = threw(1, 1, ended)
    const two = tab(memory)
    two.disk.save()
    const ticket = two.store.askSync()
    two.file.refuses = full
    for (let i = 0; i < refusals; i++) two.disk.save(i === 0)
    two.disk.answer(ticket)
    expect(two.store.w[Head.SYNC_ERRNO]).not.toBe(0)
    two.file.refuses = undefined
    // The disk Worker tries again by itself before the program has read its answer.
    two.disk.save()
    two.disk.answer(ticket)
    expect(two.store.waitSync(ticket)).toBe(0)
    expect(one.disk.isStillMine()).toBe(false)
    for (const after of cuts(memory)) expect(valueOf(after, "/new-0")).toBe(7)
  }
})

/** A tab whose sync went well, although the program that asked for it has not read that yet, and a later change. */
function savedAndNotRead(): { one: Tab; ticket: number } {
  const one = tab(new MemoryFile())
  put(one, "/a", 1)
  const ticket = one.store.askSync()
  expect(one.disk.commit()).toBe(0)
  put(one, "/b", 2)
  return { one, ticket }
}

test("a sync that went well says so, also when a save that nobody asked for is refused before the program has read it", () => {
  const { one, ticket } = savedAndNotRead()
  one.file.refuses = full
  one.disk.save()
  expect(one.store.waitSync(ticket)).toBe(0)
  one.disk.answer(ticket)
  expect(one.store.waitSync(ticket)).toBe(0)
  // What is not saved is not called saved.
  expect(one.store.isClean()).toBe(false)
  expect(one.store.sync()).toBe(-Errno.NOSPC)
  one.file.refuses = undefined
  expect(one.store.sync()).toBe(0)
})

test("a write that is refused because the file has ended is no full disk for anybody", () => {
  const { one, ticket } = savedAndNotRead()
  // The browser says that there is no room, and only then that the file has ended. So nobody is answered.
  one.file.refuses = full
  const later = one.store.askSync()
  one.disk.save(true)
  expect(one.store.waitSync(ticket)).toBe(0)
  expect(one.store.isClean()).toBe(false)
  one.file.refuses = undefined
  // A call that finds the disk full asks again, and does not take that for an answer.
  let asked = 0
  one.store.onSync = () => {
    asked++
    return one.disk.commit()
  }
  put(one, "/c", 3)
  expect(asked).toBeGreaterThan(0)
  expect(one.store.waitSync(later)).toBe(0)
})

test("the same when only the mark of a sync was refused and nothing else waits", () => {
  const { memory } = threw(1, 1, ended)
  const two = tab(memory)
  two.disk.save()
  const ticket = two.store.askSync()
  two.file.refuses = full
  two.disk.save(true)
  two.file.refuses = undefined
  expect(two.store.isClean()).toBe(false)
  put(two, "/c", 3)
  two.disk.commit()
  expect(two.store.waitSync(ticket)).toBe(0)
})
