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
import { mounted } from "../mounted.ts"

const DISK = 9
const SIZES = { inodes: 256, dentries: 512, handles: 32, pages: 256 }
const MIB = 2 ** 20
const FILE_PAGES = 64
/** Only a limit for a test that hangs. */
const HANG_MS = 10_000

function roomOf(store: SharedStore): Room {
  const room: Room = { kind: RoomKind.MEMORY, blocks: 0, free: 0, available: 0 }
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

/** A browser that says some time later how much room there is. */
class SlowFile extends MemoryFile implements OpenFile {
  readonly isLost = false
  readonly answer = Promise.withResolvers<number | undefined>()
  asked = 0
  isCurrent = async (): Promise<boolean> => true
  reopen = async (): Promise<boolean> => true
  bytesLeft(): Promise<number | undefined> {
    this.asked++
    return this.answer.promise
  }
}
const OVER = "the test is over"

/** Run the disk Worker's loop, which never sleeps for good while it has no answer. */
async function withLoop(
  file: SlowFile,
  work: (store: SharedStore, w: Int32Array, naps: number[]) => Promise<void>,
): Promise<void> {
  const at = layoutOf(SIZES)
  const memory = new SharedArrayBuffer(at.bytes)
  const disk = openVolume(memory, at, DISK, file)
  const w = new Int32Array(memory)
  const store = new SharedStore(memory, at, 1)
  const naps: number[] = []
  let isOver = false
  const loop = runDisk({
    w,
    at,
    owner: DISK,
    disk,
    file,
    sleep: (_, limitMs) => {
      naps.push(limitMs)
      if (isOver) throw new Error(OVER)
    },
    takeLock: async () => {},
    giveLockBack: async () => {},
  })
  const ended = loop.catch((error: Error) => error.message)
  try {
    await work(store, w, naps)
  } finally {
    isOver = true
    file.answer.resolve(undefined)
    Atomics.add(w, Head.DISK_WAKE, 1)
    Atomics.notify(w, Head.DISK_WAKE)
  }
  expect(await ended).toBe(OVER)
}
async function until(isTrue: () => boolean): Promise<void> {
  const latest = performance.now() + HANG_MS
  while (!isTrue()) {
    if (performance.now() > latest) throw new Error("it never came")
    await Bun.sleep(1)
  }
}

test("nobody waits for the browser's answer about the room, and it is heard although nothing happens", async () => {
  const file = new SlowFile()
  await withLoop(file, async (store, w, naps) => {
    await until(() => file.asked === 1)
    write(store, "/a", 1)
    const ticket = store.askSync()
    await until(() => w[Head.SYNC_DONE] === ticket)
    expect(naps).toEqual([])
    const { blocks } = roomOf(store)
    file.answer.resolve(64 * MIB)
    await until(() => roomOf(store).blocks !== blocks)
    expect(roomOf(store).blocks * PAGE).toBe(file.getSize() + 64 * MIB)
  })
})
