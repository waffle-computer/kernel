import { expect, test } from "bun:test"
import {
  Head,
  layoutOf,
  OpenFlag,
  PAGE,
  type Room,
  RoomKind,
  ROOT_INO,
  SharedStore,
  StoreErrno,
} from "../../kernel/core.ts"
import { type OpenFile, runDisk } from "../../../store/disk/disk-loop.ts"
import { openVolume } from "../../../store/disk/volume.ts"
import { MemoryFile } from "../memory-file.ts"
import { mounted } from "../in-typescript.ts"

const DISK = 9
const SIZES = { inodes: 256, dentries: 512, handles: 32, pages: 256 }
const MIB = 2 ** 20
const SEGMENT = MIB
const FILE_PAGES = 64
/** Only a limit for a test that hangs. */
const HANG_MS = 10_000

function roomOf(store: SharedStore): Room {
  const room: Room = {
    kind: RoomKind.MEMORY,
    blocks: 0,
    free: 0,
    available: 0,
    files: 0,
    freeFiles: 0,
  }
  store.room(0, room)
  return room
}
/** Write `pages` pages. The number of those that were taken. */
function write(store: SharedStore, path: string, pages: number): number {
  const h = store.open(ROOT_INO, path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  if (h < 0) return 0
  const count = store.write(h, new Uint8Array(pages * PAGE).fill(7), 0)
  store.close(h)
  return Math.max(0, count) / PAGE
}

test("a file takes its blocks as soon as it is written, and gives them back as soon as its end is saved", () => {
  const { store, disk } = mounted(new MemoryFile(), SIZES)
  disk.learnRoom(100 * MIB)
  write(store, "/first", 1)
  store.sync()
  const before = roomOf(store)
  expect(before.kind).toBe(RoomKind.DISK)
  expect(before.blocks * PAGE).toBe(disk.space.segments * MIB + 100 * MIB)
  write(store, "/a", FILE_PAGES)
  expect(before.free - roomOf(store).free).toBe(FILE_PAGES)
  store.sync()
  const taken = before.free - roomOf(store).free
  expect(taken).toBeGreaterThanOrEqual(FILE_PAGES)
  expect(taken).toBeLessThan(FILE_PAGES + 4)
  store.unlink(ROOT_INO, "/a")
  store.sync()
  expect(roomOf(store).free - before.free).toBeGreaterThanOrEqual(-3)
  expect(roomOf(store).blocks).toBe(before.blocks)
})

test("programs can fill what is said to be available, and are refused when nothing is", () => {
  const file = new MemoryFile()
  const { store, disk } = mounted(file, SIZES)
  file.limit = 24 * MIB
  disk.learnRoom(file.limit - file.getSize())
  write(store, "/first", 1)
  store.sync()
  let promised = roomOf(store).available
  expect(promised).toBeGreaterThan(8 * 256)
  for (let i = 0; ; i++) {
    const { available, free, blocks } = roomOf(store)
    expect(available).toBeLessThanOrEqual(free)
    expect(free).toBeLessThanOrEqual(blocks)
    const count = write(store, `/${i}`, FILE_PAGES)
    promised -= count
    if (count < FILE_PAGES || store.sync() !== 0) break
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
  expect(roomOf(store).available).toBe(0)
  file.limit = Infinity
  store.unlink(ROOT_INO, "/0")
  store.sync()
  for (let i = 0; i < 60; i++) {
    write(store, `/more ${i}`, FILE_PAGES)
    store.sync()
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
  const at = layoutOf(SIZES)
  const memory = new SharedArrayBuffer(at.bytes)
  const disk = openVolume(memory, at, DISK, file)
  const w = new Int32Array(memory)
  const store = new SharedStore(memory, at, 1)
  function* sync(): Generator<void, boolean> {
    const ticket = store.askSync()
    while (w[Head.SYNC_DONE] !== ticket) yield
    return w[Head.SYNC_ERRNO] === 0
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
    for (let i = 0; i < 40; i++) store.unlink(ROOT_INO, `/${i}`)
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
    owner: DISK,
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
  const at = layoutOf(SIZES)
  const memory = new SharedArrayBuffer(at.bytes)
  const disk = openVolume(memory, at, DISK, file)
  const w = new Int32Array(memory)
  const store = new SharedStore(memory, at, 1)
  let hasSlept = false
  const loop = runDisk({
    w,
    at,
    owner: DISK,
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
    write(store, path, 1)
    const ticket = store.askSync()
    await until(() => w[Head.SYNC_DONE] === ticket || hasSlept)
    expect(hasSlept).toBe(false)
  }
  file.answer.resolve(64 * MIB)
  expect(await ended).toBe(ASLEEP)
  expect(roomOf(store).blocks * PAGE).toBe(file.getSize() + 64 * MIB)
})
