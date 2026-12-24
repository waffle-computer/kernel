/** Files of a page without a volume, with the Worker that keeps them played in the same thread. */
import { expect, test } from "bun:test"
import { letGo } from "../../../store/disk/disk-hold.ts"
import { askLoad, runDisk } from "../../../store/disk/disk-loop.ts"
import { FileInMemory } from "../../../store/disk/memory-file.ts"
import { openInMemory } from "../../../store/disk/volume.ts"
import { formatInMemory, untilNeeded } from "../../../kernel/page/memory-files.ts"
import {
  check,
  Files,
  FIRST_VOLUME,
  Head,
  kernelLayout,
  LOAD_NAMES,
  LOAD_ROOM,
  LoadField,
  LoadState,
  layoutOf,
  newMemory,
  OpenFlag,
  PAGE,
  type Room,
  RoomKind,
  ROOT_INO,
  SharedStore,
  StoreErrno as Errno,
  Volumes,
} from "../core.ts"

const PROGRAMS = 1
const KEEPER = 9
const SIZES = { inodes: 64, dentries: 128, handles: 16, pages: 128 }
/** The shared pages have room for less than a third of this. */
const LIMIT = 400
/** 16 MiB, which is several parts of the file. */
const LARGE_LIMIT = 4096
/** The volume's own lists and its log, in parts of 1 MiB. */
const MOST_WHEN_EMPTY = 5 << 20
/** What the lists of the volume may take of the limit, and what programs may have written since the last look. */
const LEEWAY = 40
const MAKE = OpenFlag.CREAT | OpenFlag.READ | OpenFlag.WRITE

/** The Worker comes with the first question, and finds what was made before that. */
function world(file = new FileInMemory(), limit = LIMIT) {
  const at = layoutOf(SIZES)
  const memory = new SharedArrayBuffer(at.bytes)
  formatInMemory(memory, at, limit)
  const w = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  const store = new SharedStore(memory, at, PROGRAMS)
  let disk: ReturnType<typeof openInMemory> | undefined
  const keeper = () => (disk ??= openInMemory(memory, at, KEEPER, file, limit))
  let asked = 0
  const ask = (ino: number, first: number, count: number): number => {
    asked++
    return askLoad(w, PROGRAMS, ino, first, count, () => void keeper().serveLoads())
  }
  store.loader = {
    load: ask,
    names: (directory) => ask(directory, LOAD_NAMES, 0),
    room: (pages) => ask(0, LOAD_ROOM, pages),
  }
  store.onSync = () => keeper().commit()
  /** Adds pages until there is no room, or there are `most`. Each says which one it is. */
  const fill = (path: string, most = Infinity): { pages: number; answer: number } => {
    const handle = store.open(ROOT_INO, path, MAKE, 0o644)
    let pages = 0
    let answer = handle < 0 ? handle : PAGE
    while (pages < most && answer === PAGE) {
      answer = store.write(handle, new Uint8Array(PAGE).fill(pages % 251), pages * PAGE)
      if (answer === PAGE) pages++
    }
    if (handle > 0) store.close(handle)
    return { pages, answer }
  }
  const wrongPages = (path: string, pages: number): number => {
    const handle = store.open(ROOT_INO, path, OpenFlag.READ, 0)
    const page = new Uint8Array(PAGE)
    let wrong = 0
    for (let index = 0; index < pages; index++) {
      const isWhole = store.read(handle, page, index * PAGE) === PAGE
      if (!isWhole || page.some((byte) => byte !== index % 251)) wrong++
    }
    store.close(handle)
    return wrong
  }
  return { w, at, memory, keeper, store, file, asked: () => asked, fill, wrongPages }
}

test("files have the limit again and again, and keep what is in them", () => {
  const { store, fill, wrongPages } = world()
  for (let round = 0; round < 3; round++) {
    const { pages, answer } = fill("/a")
    expect(answer).toBe(-Errno.NOSPC)
    expect(Math.abs(pages - LIMIT)).toBeLessThan(LEEWAY)
    expect(wrongPages("/a", pages)).toBe(0)
    expect(check(store)).toEqual([])
    expect(store.unlink(ROOT_INO, "/a")).toBe(0)
  }
})

test("the Worker gives its memory back when files go", () => {
  const { store, keeper, file, fill } = world(new FileInMemory(), LARGE_LIMIT)
  fill("/a", LARGE_LIMIT / 2)
  expect(file.used).toBeGreaterThan((LARGE_LIMIT / 4) * PAGE)
  store.unlink(ROOT_INO, "/a")
  // One save is enough. When nobody changes anything after that, there is no other.
  keeper().commit()
  expect(file.used).toBeLessThanOrEqual(MOST_WHEN_EMPTY)
})

test("a volume that is mounted has as much room as the page allows", () => {
  const { store, fill, wrongPages } = world()
  expect(store.mkdir(ROOT_INO, "/m", 0o755)).toBe(0)
  expect(new Volumes(store).mount("/m")).toBeGreaterThan(0)
  const pages = SIZES.pages * 2
  expect(fill("/m/a", pages).pages).toBe(pages)
  expect(wrongPages("/m/a", pages)).toBe(0)
})

test("there can be more files, and files with a map of their pages, than shared memory has room for", () => {
  const { store, fill, wrongPages } = world()
  const many = SIZES.inodes * 4
  // Whoever leaves memory does so with its directory.
  for (let i = 0; i < many; i++) {
    if (i % 16 === 0) expect(store.mkdir(ROOT_INO, `/d${i / 16}`, 0o755)).toBe(0)
    expect(fill(`/d${i >> 4}/f${i}`, 1).pages).toBe(1)
  }
  for (let i = 0; i < many; i++) expect(wrongPages(`/d${i >> 4}/f${i}`, 1)).toBe(0)
  expect(check(store)).toEqual([])
})

// Firefox throws nothing but this text.
const REFUSALS = [new RangeError("Array buffer allocation failed"), "out of memory"]
test.each(REFUSALS)("a browser without memory is a full disk, and loses nothing: %p", (refusal) => {
  let isEmpty = false
  const make = (bytes: number): Uint8Array<ArrayBuffer> => {
    if (isEmpty) throw refusal
    return new Uint8Array(bytes)
  }
  const { w, store, fill, wrongPages } = world(new FileInMemory(make), LARGE_LIMIT)
  const before = fill("/a", SIZES.pages)
  isEmpty = true
  const { answer, pages } = fill("/b")
  expect([before.pages, answer]).toEqual([SIZES.pages, -Errno.NOSPC])
  expect(pages).toBeLessThan(LARGE_LIMIT / 4)
  // Programs hear this one.
  expect(w[Head.SYNC_ERRNO]).toBe(Errno.NOSPC)
  expect(wrongPages("/a", SIZES.pages) + wrongPages("/b", pages)).toBe(0)
  isEmpty = false
  expect(store.unlink(ROOT_INO, "/a")).toBe(0)
  expect(check(store)).toEqual([])
})

test("programs hear about the same room before the Worker is there and after", () => {
  const { store, keeper, fill, asked } = world(new FileInMemory(), LARGE_LIMIT)
  const room: Room = { kind: RoomKind.OTHER, blocks: 0, free: 0, available: 0 }
  const taken = (): number => {
    store.room(FIRST_VOLUME, room)
    expect([room.kind, room.blocks, room.available]).toEqual([
      RoomKind.MEMORY,
      LARGE_LIMIT,
      room.free,
    ])
    return LARGE_LIMIT - room.free
  }
  expect(taken()).toBe(0)
  fill("/a", 32)
  expect([taken(), asked()]).toEqual([32, 0])
  fill("/b", 1000)
  expect(asked()).toBeGreaterThan(0)
  keeper().commit()
  expect(Math.abs(taken() - 1032)).toBeLessThan(LEEWAY)
  expect(fill("/c").answer).toBe(-Errno.NOSPC)
  keeper().commit()
  taken()
  expect(room.free).toBeLessThan(LEEWAY)
})

test("nothing waits for a save, and nothing is called saved", () => {
  const { store, asked, fill } = world()
  fill("/a", 3)
  expect(store.sync()).toBe(0)
  expect(asked()).toBe(0)
  const at = kernelLayout()
  const memory = newMemory(at)
  formatInMemory(memory, at, LIMIT)
  expect(new Files(memory, at, PROGRAMS).isDurable).toBe(false)
})

test("the Worker is needed before the last page is gone, and not for a few", async () => {
  const { w, at, store, fill } = world()
  let isNeeded = false
  const needed = untilNeeded(w, at, new AbortController().signal).then(() => (isNeeded = true))
  // The page makes its own changes like this.
  store.lock.mayPark = false
  await store.whenTaken(() => store.mkdir(ROOT_INO, "/made", 0o755))
  store.lock.mayPark = true
  fill("/small", SIZES.pages / 8)
  expect(w[Head.DISK_WAKE]).toBe(0)
  await Bun.sleep(1)
  expect(isNeeded).toBe(false)
  fill("/more", SIZES.pages / 4)
  expect(w[Head.PAGES_LEFT]).toBeGreaterThan(0)
  await needed
})

test("a full table of files needs the Worker too, also while there are pages enough", async () => {
  const { w, at, store } = world()
  const waits = new Error("it waits")
  const waitForEver = (): never => {
    throw waits
  }
  const askRoom = (pages: number): number => askLoad(w, PROGRAMS, 0, LOAD_ROOM, pages, waitForEver)
  store.loader = { load: waitForEver, names: waitForEver, room: askRoom }
  const needed = untilNeeded(w, at, new AbortController().signal)
  const fillTable = (): void => {
    for (let made = 0; store.mkdir(ROOT_INO, `/d${made}`, 0o755) === 0; made++);
  }
  expect(fillTable).toThrow(waits)
  expect(w[Head.PAGES_LEFT]).toBeGreaterThan(SIZES.pages / 2)
  expect(w[Head.LOADS + PROGRAMS * LoadField.WORDS + LoadField.STATE]).toBe(LoadState.ASKED)
  await needed
})

test("a page that ends stops the wait for a need, and the Worker", async () => {
  const { w, at, keeper, file } = world()
  const ending = new AbortController()
  const needed = untilNeeded(w, at, ending.signal)
  ending.abort()
  await needed
  const isOver = Promise.withResolvers<void>()
  const giveLockBack = (): Promise<never> => {
    isOver.resolve()
    return new Promise(() => {})
  }
  const takeLock = (): Promise<void> => Promise.resolve()
  const sleep = (): never => expect.unreachable("it sleeps")
  letGo(w)
  void runDisk({ w, at, owner: KEEPER, disk: keeper(), file, sleep, takeLock, giveLockBack })
  await isOver.promise
})
