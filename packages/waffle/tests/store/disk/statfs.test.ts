import { afterAll, expect, test } from "bun:test"
import { Head, PAGE } from "../../../kernel/tables/store.ts"
import { OpenFlag, ROOT_INO, Errno as StoreErrno } from "../../../kernel/tables/files.ts"
import { FOLLOW } from "../../../kernel/abi/file-calls.ts"
import { type OpenFile, runDisk } from "../../../store/disk/disk-loop.ts"
import { MemoryFile } from "../memory-file.ts"
import { mounted } from "../mounted.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { STATFS_BYTES } from "../../../kernel/abi/room.ts"
import { AT_CWD, newWorker, OTHER } from "../../kernel/world.ts"
import { Program } from "../../kernel/compare/program.ts"
import { programTask } from "../../kernel/processes.ts"
import type { Programs } from "../programs.ts"
import { expectRemoved, expectPages, expectSync, removeIfPresent, writeSome } from "./checked.ts"

await chooseForFile(afterAll)

const SIZES = { inodes: 256, pages: 256 }
const MIB = 2 ** 20
const SEGMENT = MIB
const FILE_PAGES = 64
/** Only a limit for a test that hangs. */
const HANG_MS = 10_000

/** The type in struct statfs is WAFF in little endian. */
const DISK_MAGIC = 0x46464157
function typeOfRoot({ memory, at }: Programs): number {
  const world = newWorker(memory, at, OTHER, [])
  const caller = new Program(world, false).as(programTask(world.kernel))
  expect(caller.call("path_statfs", AT_CWD, FOLLOW, "/", STATFS_BYTES)).toBe(0)
  return caller.word()
}
const roomOf = (store: Programs) => store.room("/")

/** Write `pages` pages. The number of those that were taken. */
function write(store: Programs, path: string, pages: number): number {
  const h = store.open(path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  if (h === -StoreErrno.NOSPC) return 0
  expect(h).toBeGreaterThan(0)
  const count = writeSome(store, h, new Uint8Array(pages * PAGE).fill(7))
  expect(store.close(h)).toBe(0)
  return count === -StoreErrno.NOSPC ? 0 : count / PAGE
}

test("a file takes its blocks as soon as it is written, and gives them back as soon as its end is saved", () => {
  const { store, disk } = mounted(new MemoryFile(), SIZES)
  disk.learnRoom(100 * MIB)
  expect(write(store, "/first", 1)).toBe(1)
  expectSync(store)
  const before = roomOf(store)
  expect(typeOfRoot(store)).toBe(DISK_MAGIC)
  expect(before.blocks * PAGE).toBe(disk.space.segments * MIB + 100 * MIB)
  expect(write(store, "/a", FILE_PAGES)).toBe(FILE_PAGES)
  expect(before.free - roomOf(store).free).toBe(FILE_PAGES)
  expectSync(store)
  const taken = before.free - roomOf(store).free
  expect(taken).toBeGreaterThanOrEqual(FILE_PAGES)
  expect(taken).toBeLessThan(FILE_PAGES + 4)
  expectRemoved(store, "/a")
  expectSync(store)
  expect(roomOf(store).free - before.free).toBeGreaterThanOrEqual(-3)
  expect(roomOf(store).blocks).toBe(before.blocks)
})

test("programs can fill what is said to be available, and are refused when nothing is", () => {
  const file = new MemoryFile()
  const { store, disk } = mounted(file, SIZES)
  file.limit = 24 * MIB
  disk.learnRoom(file.limit - file.getSize())
  expect(write(store, "/first", 1)).toBe(1)
  expectSync(store)
  let promised = roomOf(store).available
  expect(promised).toBeGreaterThan(8 * 256)
  for (let i = 0; ; i++) {
    const { available, free, blocks } = roomOf(store)
    expect(available).toBeLessThanOrEqual(free)
    expect(free).toBeLessThanOrEqual(blocks)
    const count = write(store, `/${i}`, FILE_PAGES)
    promised -= count
    if (count < FILE_PAGES) break
    const result = store.sync()
    if (result === -StoreErrno.NOSPC) break
    expect(result).toBe(0)
  }
  expect(promised).toBeLessThanOrEqual(0)
  const { available, blocks } = roomOf(store)
  expect(available).toBeLessThan(FILE_PAGES)
  expect(blocks * PAGE).toBe(file.limit)
})

test("when the browser refuses a larger file, the disk is as large as the file is", () => {
  const file = new MemoryFile()
  const { store, disk } = mounted(file, SIZES)
  disk.learnRoom(1000 * MIB)
  file.limit = file.getSize()
  let errno = 0
  for (let i = 0; errno === 0; i++)
    errno = write(store, `/${i}`, FILE_PAGES) < FILE_PAGES ? -StoreErrno.NOSPC : store.sync()
  expect(roomOf(store).blocks * PAGE).toBe(file.getSize())
  expect(errno).toBe(-StoreErrno.NOSPC)
  expect(roomOf(store).available).toBe(0)
  file.limit = Infinity
  expectRemoved(store, "/0")
  expectSync(store)
  for (let i = 0; i < 60; i++) {
    expect(write(store, `/more ${i}`, FILE_PAGES)).toBe(FILE_PAGES)
    expectSync(store)
  }
  expect(roomOf(store).blocks * PAGE).toBe(file.getSize())
  expect(roomOf(store).blocks).toBe(disk.space.segments * 256)
})

/** A browser that knows how much more the file can get. */
class QuotaFile extends MemoryFile implements OpenFile {
  readonly isLost = false
  asked = 0
  isSiteKept = async (): Promise<boolean> => true
  isCurrent = async (): Promise<boolean> => true
  reopen = async (): Promise<boolean> => true
  bytesLeft(): Promise<number> {
    // Whoever asks without end never lets this test go on.
    if (++this.asked > 100) throw new Error("the browser is asked again and again")
    return Promise.resolve(this.limit - this.getSize())
  }
}
const FINISHED = "the program has finished"

test("once a file has grown after it could not, the browser is asked again how much room there is", async () => {
  const file = new QuotaFile()
  file.limit = 1000 * MIB
  const { store, disk } = mounted(file, SIZES)
  const { w, at } = store
  expect(disk.loader.names(ROOT_INO)).toBe(0)
  store.loader = undefined
  store.onSync = () => {
    throw new Error("the disk is busy")
  }
  function* sync(): Generator<void, boolean> {
    const ticket = store.askSync()
    while (w[Head.SYNC_DONE] !== ticket) yield
    const result = store.waitSync(ticket)
    if (result === -StoreErrno.NOSPC) return false
    expect(result).toBe(0)
    return true
  }
  function* save(path: string): Generator<void, boolean> {
    return write(store, path, FILE_PAGES) === FILE_PAGES && (yield* sync())
  }
  function* program(): Generator<void> {
    expect(yield* save("/first")).toBe(true)
    expect(roomOf(store).blocks * PAGE).toBe(file.limit)
    file.limit = file.getSize()
    for (let i = 0; yield* save(`/${i}`); i++);
    expect(roomOf(store).blocks * PAGE).toBe(file.limit)
    expect(file.asked).toBe(1)
    file.limit = 1000 * MIB
    for (let i = 0; i < 40; i++) removeIfPresent(store, `/${i}`)
    expect(yield* sync()).toBe(true)
    // It grows more than once, and that is one question.
    const size = file.getSize()
    for (let i = 0; file.getSize() < size + 3 * SEGMENT; i++)
      expect(yield* save(`/later ${i}`)).toBe(true)
    // In whole segments, and the file has grown while the question was on its way.
    expect(roomOf(store).blocks * PAGE).toBeGreaterThan(900 * MIB)
    expect(file.asked).toBe(2)
  }
  const steps = program()
  let left = 10_000
  const loop = runDisk({
    w,
    at,
    owner: disk.lock.owner,
    disk,
    file,
    sleep: () => {
      if (left-- === 0) throw new Error("the disk never answered")
      if (steps.next().done) throw new Error(FINISHED)
    },
    takeLock: async () => {},
    giveLockBack: async () => {},
  })
  expect(await loop.catch((error: Error) => error.message)).toBe(FINISHED)
})

/** A browser that says some time later how much room there is. */
class SlowFile extends MemoryFile implements OpenFile {
  readonly isLost = false
  readonly answer = Promise.withResolvers<number | undefined>()
  asked = 0
  isSiteKept = async (): Promise<boolean> => true
  isCurrent = async (): Promise<boolean> => true
  reopen = async (): Promise<boolean> => true
  bytesLeft(): Promise<number | undefined> {
    this.asked++
    return this.answer.promise
  }
}
const ASLEEP = "it sleeps until something changes"

async function until(isTrue: () => boolean): Promise<void> {
  const latest = performance.now() + HANG_MS
  while (!isTrue()) {
    if (performance.now() > latest) throw new Error("it never came")
    await Bun.sleep(1)
  }
}

test("nobody waits for the browser's answer about the room, and it is heard although nothing happens", async () => {
  const file = new SlowFile()
  const { store, disk } = mounted(file, SIZES)
  const { w, at } = store
  expect(disk.loader.names(ROOT_INO)).toBe(0)
  store.loader = undefined
  store.onSync = () => {
    throw new Error("the disk is busy")
  }
  let hasSlept = false
  const loop = runDisk({
    w,
    at,
    owner: disk.lock.owner,
    disk,
    file,
    // In a browser this Worker hears nothing from here on.
    sleep: () => {
      hasSlept = true
      throw new Error(ASLEEP)
    },
    takeLock: async () => {},
    giveLockBack: async () => {},
  })
  const ended = loop.catch((error: Error) => error.message)
  await until(() => file.asked === 1)
  // Twice, because the question is given up after some seconds.
  for (const path of ["/a", "/b"]) {
    expect(write(store, path, 1)).toBe(1)
    const ticket = store.askSync()
    await until(() => w[Head.SYNC_DONE] === ticket || hasSlept)
    expect(hasSlept).toBe(false)
    expect(store.waitSync(ticket)).toBe(0)
    expectPages(
      mounted(
        file.crashed(() => false),
        SIZES,
      ).store,
      path,
      [7],
    )
  }
  file.answer.resolve(64 * MIB)
  expect(await ended).toBe(ASLEEP)
  expect(roomOf(store).blocks * PAGE).toBe(file.getSize() + 64 * MIB)
})
