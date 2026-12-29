import { afterAll, expect, test } from "bun:test"
import {
  FileState,
  Head,
  OpenFlag,
  PAGE,
  ROOT_INO,
  StoreErrno as Errno,
} from "../../kernel/core.ts"
import { fileState, isLetGo, letGo, takeBack } from "../../../store/disk/disk-hold.ts"
import { runDisk } from "../../../store/disk/disk-loop.ts"
import { MemoryFile } from "../memory-file.ts"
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
function put(store: Programs, path: string, pages: number): number {
  const h = store.open(path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  if (h === -Errno.NOSPC) return 0
  expect(h).toBeGreaterThan(0)
  const page = new Uint8Array(PAGE).fill(7)
  let done = 0
  for (; done < pages; done++) {
    const written = store.write(h, page, done * PAGE)
    if (written === -Errno.NOSPC) break
    expect(written).toBe(PAGE)
  }
  store.close(h)
  return done
}
/** Just what fits into memory still finds room in it, and it may not grow. */
function nearlyFull(): MemoryFile {
  const file = new MemoryFile()
  file.limit = LIMIT
  const { store, disk } = mounted(file, SIZES)
  for (let i = 0; file.getSize() < LIMIT || disk.space.free > SIZES.pages + OLD_PAGES; i++)
    expect([put(store, `/old${i}`, OLD_PAGES), store.sync()]).toEqual([OLD_PAGES, 0])
  return file
}

interface Course {
  /** What another program does while the last flush before the file is closed runs. */
  duringLastFlush?(store: Programs): void
  whileClosed?(store: Programs): void
}
interface Seen {
  /** From when the file was given up until it was closed. The page waits as long. */
  lastFlushes: number
  lastQuestions: number
  /** How often a program wanted to know from the disk whether there is room, while the file was closed. */
  asked: number
}
/**
 * A nearly full volume is saved a last time, with much to write, and its file is closed and taken back. Then files are deleted,
 * and that has to be saved.
 */
async function deletedAfter({ duringLastFlush, whileClosed }: Course): Promise<Seen> {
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
  const { store, disk } = mounted(file, SIZES)
  const { w, at } = store
  expect(disk.loader.names(ROOT_INO)).toBe(0)
  store.loader = undefined
  const seen: Seen = { lastFlushes: 0, lastQuestions: 0, asked: 0 }
  file.flush = () => {
    data.flush()
    if (!isLetGo(w)) return
    seen.lastFlushes++
    duringLastFlush?.(store)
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
    expect(put(store, "/new", SIZES.pages)).toBeGreaterThan(0)
    // Its blocks are free only some flushes later, and the last save doesn't wait for that.
    expect(store.unlink(`/old${DELETED}`)).toBe(0)
    letGo(w)
    while (fileState(w) !== FileState.CLOSED) yield
    whileClosed?.(store)
    takeBack(w)
    while (fileState(w) !== FileState.OPEN) yield
    for (let i = 0; i < DELETED; i++) expect(store.unlink(`/old${i}`)).toBe(0)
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
  return seen
}
/** Until no more is taken. */
function addAll(store: Programs): void {
  for (let i = 0; put(store, `/more${i}`, 20) === 20; i++);
}
/** That needs no more room in memory, but new blocks on the disk. */
const writeAgain = (store: Programs): void => {
  expect(put(store, "/new", SIZES.pages)).toBeGreaterThan(0)
}

test("a deletion can be saved after programs have written while the file was closed", async () => {
  const { lastFlushes, lastQuestions, asked } = await deletedAfter({ whileClosed: addAll })
  expect([lastFlushes, lastQuestions]).toEqual([1, 0])
  // Nobody is told that the disk is full before it has been asked again.
  expect(asked).toBeGreaterThan(0)
})

test("a deletion can be saved after a program has written during the last flush before", async () => {
  const { lastFlushes } = await deletedAfter({ duringLastFlush: writeAgain })
  expect(lastFlushes).toBe(1)
})
