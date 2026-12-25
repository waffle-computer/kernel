import { expect, test } from "bun:test"
import {
  DiskHold,
  FileState,
  Head,
  layoutOf,
  OpenFlag,
  PAGE,
  ROOT_INO,
  SharedStore,
  StoreErrno as Errno,
  type StoreSizes as Sizes,
} from "../../kernel/core.ts"
import { fileState, letGo, takeBack } from "../../../store/disk/disk-hold.ts"
import { runDisk } from "../../../store/disk/disk-loop.ts"
import { openVolume } from "../../../store/disk/volume.ts"
import { MemoryFile } from "../memory-file.ts"
import { mounted } from "../mounted.ts"

const SIZES: Sizes = { inodes: 256, dentries: 512, handles: 32, pages: 1024 }
const LIMIT = 16 << 20
const OLD_PAGES = 40
const DELETED = 16
const DISK = 9
const FINISHED = "the program has finished"

/** How many pages the file took. */
function put(store: SharedStore, path: string, pages: number): number {
  const h = store.open(ROOT_INO, path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  if (h < 0) return 0
  const page = new Uint8Array(PAGE).fill(7)
  let done = 0
  while (done < pages && store.write(h, page, done * PAGE) === PAGE) done++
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
  duringLastFlush?(store: SharedStore): void
  whileClosed?(store: SharedStore): void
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
  const at = layoutOf(SIZES)
  const memory = new SharedArrayBuffer(at.bytes)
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
  const disk = openVolume(memory, at, DISK, file)
  disk.loader.names(ROOT_INO)
  const store = new SharedStore(memory, at, 1)
  const { w } = store
  const seen: Seen = { lastFlushes: 0, lastQuestions: 0, asked: 0 }
  const isGivenUp = (): boolean => Atomics.load(w, Head.DISK_HOLD) === DiskHold.LET_GO
  file.flush = () => {
    data.flush()
    if (!isGivenUp()) return
    seen.lastFlushes++
    duringLastFlush?.(store)
  }
  file.isCurrent = async () => {
    if (isGivenUp()) seen.lastQuestions++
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
    expect(store.chmod(ROOT_INO, `/old${DELETED + 1}`, 0o600)).toBe(0)
    expect(yield* sync()).toBe(0)
    put(store, "/new", SIZES.pages)
    // Its blocks are free only some flushes later, and the last save doesn't wait for that.
    expect(store.unlink(ROOT_INO, `/old${DELETED}`)).toBe(0)
    letGo(w)
    while (fileState(w) !== FileState.CLOSED) yield
    whileClosed?.(store)
    takeBack(w)
    while (fileState(w) !== FileState.OPEN) yield
    for (let i = 0; i < DELETED; i++) expect(store.unlink(ROOT_INO, `/old${i}`)).toBe(0)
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
    owner: DISK,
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
function addAll(store: SharedStore): void {
  for (let i = 0; put(store, `/more${i}`, 20) === 20; i++);
}
/** That needs no more room in memory, but new blocks on the disk. */
const writeAgain = (store: SharedStore): void => void put(store, "/new", SIZES.pages)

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
