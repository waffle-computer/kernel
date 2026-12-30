import { afterAll, expect, test } from "bun:test"
import { FileState, Head, PAGE } from "../../../kernel/tables/store.ts"
import { OpenFlag, ROOT_INO, Errno } from "../../../kernel/tables/files.ts"
import { fileState, isLetGo, letGo, takeBack } from "../../../store/disk/disk-hold.ts"
import { runDisk } from "../../../store/disk/disk-loop.ts"
import { MemoryFile } from "../memory-file.ts"
import { expectPages, expectRemoved, expectSync } from "./checked.ts"
import { mounted } from "../mounted.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import type { Programs } from "../programs.ts"

await chooseForFile(afterAll)

const SIZES = { inodes: 256, pages: 1024 }
const LIMIT = 16 << 20
const OLD_PAGES = 40
const DELETED = 16
const FINISHED = "the program has finished"

/** How many pages the file took. */
function put(
  store: Programs,
  path: string,
  pages: number,
  value = 7,
  mayRefuseOpen = false,
): number {
  const h = store.open(path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  if (mayRefuseOpen && h === -Errno.NOSPC) return 0
  expect(h).toBeGreaterThan(0)
  const page = new Uint8Array(PAGE).fill(value)
  let done = 0
  for (; done < pages; done++) {
    const written = store.write(h, page, done * PAGE)
    if (written === -Errno.NOSPC) break
    expect(written).toBe(PAGE)
  }
  expect(store.close(h)).toBe(0)
  return done
}
/** Just what fits into memory still finds room in it, and it may not grow. */
function nearlyFull(): MemoryFile {
  const file = new MemoryFile()
  file.limit = LIMIT
  const { store, disk } = mounted(file, SIZES)
  for (let i = 0; file.getSize() < LIMIT || disk.space.free > SIZES.pages + OLD_PAGES; i++) {
    expect(put(store, `/old${i}`, OLD_PAGES)).toBe(OLD_PAGES)
    expectSync(store)
  }
  return file
}

interface Course {
  pages?: number
  /** What another program does while the last flush before the file is closed runs. */
  duringLastFlush?(store: Programs): number
  whileClosed?(store: Programs): void
}
interface Seen {
  /** From when the file was given up until it was closed. The page waits as long. */
  lastFlushes: number
  lastQuestions: number
  /** How often a program wanted to know from the disk whether there is room, while the file was closed. */
  asked: number
  replaced: number
}
/**
 * A nearly full volume is saved a last time, with much to write, and its file is closed and taken back. Then files are deleted,
 * and that has to be saved.
 */
async function deletedAfter({
  pages = SIZES.pages,
  duringLastFlush,
  whileClosed,
}: Course): Promise<Seen> {
  const data = nearlyFull()
  const file = {
    isLost: false,
    read: data.read.bind(data),
    write: data.write.bind(data),
    flush: data.flush.bind(data),
    getSize: data.getSize.bind(data),
    truncate: data.truncate.bind(data),
    close: () => {},
    isSiteKept: async () => true,
    isCurrent: async () => true,
    reopen: async () => true,
  }
  const { store, disk } = mounted(file, { ...SIZES, pages })
  const { w, at } = store
  expect(disk.loader.names(ROOT_INO)).toBe(0)
  store.loader = undefined
  let original = 0
  const seen = { lastFlushes: 0, lastQuestions: 0, asked: 0, replaced: 0 }
  file.flush = () => {
    data.flush()
    if (!isLetGo(w)) return
    seen.lastFlushes++
    // The disk can flush the new change again before closing. The other program writes only once.
    if (seen.lastFlushes === 1 && duringLastFlush) seen.replaced = duringLastFlush(store)
  }
  file.isCurrent = async () => {
    if (isLetGo(w)) seen.lastQuestions++
    return true
  }
  // Whoever asks the disk Worker for room waits until the file is back. Here that counts as not written.
  store.onSync = () => {
    if (fileState(w) === FileState.CLOSED) seen.asked++
    return -Errno.NOSPC
  }
  function* sync(): Generator<void, number> {
    const ticket = store.askSync()
    while (Atomics.load(w, Head.SYNC_DONE) - ticket < 0) yield
    return store.waitSync(ticket)
  }
  function* program(): Generator<void> {
    // The first save after an opening makes more flushes. These tests are about a later one.
    expect(store.chmod(`/old${DELETED + 1}`, 0o600)).toBe(0)
    expect(yield* sync()).toBe(0)
    original = put(store, "/new", pages)
    expect(original).toBeGreaterThan(0)
    // Its blocks are free only some flushes later, and the last save doesn't wait for that.
    expectRemoved(store, `/old${DELETED}`)
    letGo(w)
    while (fileState(w) !== FileState.CLOSED) yield
    whileClosed?.(store)
    takeBack(w)
    while (fileState(w) !== FileState.OPEN) yield
    for (let i = 0; i < DELETED; i++) expectRemoved(store, `/old${i}`)
    expect(yield* sync()).toBe(0)
  }
  const steps = program()
  const sleep = (): void => {
    if (steps.next().done) throw new Error(FINISHED)
  }
  const nothing = async (): Promise<void> => {}
  const loop = runDisk({
    w,
    at,
    owner: disk.lock.owner,
    disk,
    file,
    sleep,
    takeLock: nothing,
    giveLockBack: nothing,
  })
  await expect(loop).rejects.toThrow(FINISHED)
  const again = mounted(
    data.crashed(() => false),
    SIZES,
  ).store
  for (let i = 0; i <= DELETED; i++)
    expect(again.open(`/old${i}`, OpenFlag.READ, 0)).toBe(-Errno.NOENT)
  const kept = Array.from({ length: Math.max(original, seen.replaced) }, (_, i) =>
    i < seen.replaced ? 8 : 7,
  )
  expectPages(again, "/new", kept)
  return seen
}
/** Until no more is taken. */
function addAll(store: Programs): void {
  for (let i = 0; put(store, `/more${i}`, 20, 7, true) === 20; i++);
}

test("a deletion can be saved after programs have asked for room while the file was closed", async () => {
  const { lastFlushes, lastQuestions, asked } = await deletedAfter({ whileClosed: addAll })
  expect([lastFlushes, lastQuestions]).toEqual([1, 0])
  // Nobody is told that the disk is full before it has been asked again.
  expect(asked).toBeGreaterThan(0)
})

test("the last flush refuses an overwrite that cannot be saved and still allows deletions", async () => {
  const { lastFlushes, replaced } = await deletedAfter({
    duringLastFlush: (store) => put(store, "/new", SIZES.pages, 8),
  })
  expect([lastFlushes, replaced]).toEqual([1, 0])
})

test("a deletion can be saved after a program has written during the last flush before", async () => {
  // With half the cache to save, the same nearly full volume has room for a second set of changes.
  const pages = SIZES.pages / 2
  const { lastFlushes, replaced } = await deletedAfter({
    pages,
    duringLastFlush: (store) => put(store, "/new", pages, 8),
  })
  expect([1, 2]).toContain(lastFlushes)
  expect(replaced).toBeGreaterThan(0)
})
