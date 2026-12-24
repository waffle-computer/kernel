/** Files that are only in memory, with the Worker that keeps them played in the same thread. */
import { expect, test } from "bun:test"
import { letGo } from "../../../store/disk/disk-hold.ts"
import { askLoad } from "../../../store/disk/disk-loop.ts"
import { formatInMemory, untilNeeded } from "../../../kernel/page/memory-files.ts"
import { MemoryKeeper } from "../../../kernel/page/memory-keeper.ts"
import {
  check,
  Head,
  layoutOf,
  LOAD_NAMES,
  LOAD_ROOM,
  LoadField,
  LoadState,
  MemoryPlaces,
  newStat,
  OpenFlag,
  PAGE,
  ROOT_INO,
  SharedStore,
  StoreErrno as Errno,
} from "../core.ts"

const PROGRAMS = 1
const KEEPER = 9
const SIZES = { inodes: 64, dentries: 64, handles: 16, pages: 128 }
/** The shared pages have room for less than a third of this. */
const LIMIT = 400
const MAKE = OpenFlag.CREAT | OpenFlag.READ | OpenFlag.WRITE

/** As when the browser has no more memory after so many pages. */
class ShortPlaces extends MemoryPlaces {
  constructor(
    private readonly most: number,
    private readonly refusal: unknown,
  ) {
    super(LIMIT)
  }
  override put(row: number, index: number, page: Uint8Array): number {
    if (this.used >= this.most) throw this.refusal
    return super.put(row, index, page)
  }
}
function world(places = new MemoryPlaces(LIMIT)) {
  const at = layoutOf(SIZES)
  const memory = new SharedArrayBuffer(at.bytes)
  formatInMemory(memory, at, LIMIT)
  const w = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  const keeper = new MemoryKeeper(w, at, KEEPER, places)
  const store = new SharedStore(memory, at, PROGRAMS)
  let asked = 0
  const ask = (ino: number, first: number, count: number): number => {
    asked++
    return askLoad(w, PROGRAMS, ino, first, count, () => void keeper.turn())
  }
  store.loader = {
    load: ask,
    names: (directory) => ask(directory, LOAD_NAMES, 0),
    room: (pages) => ask(0, LOAD_ROOM, pages),
  }
  /** Adds pages until there is no room, or there are `most`. Each says which one it is. */
  const fill = (path: string, most = Infinity): { pages: number; answer: number } => {
    const handle = store.open(ROOT_INO, path, MAKE, 0o644)
    let pages = 0
    let answer = PAGE
    while (pages < most && answer === PAGE) {
      answer = store.write(handle, new Uint8Array(PAGE).fill(pages % 251), pages * PAGE)
      if (answer === PAGE) pages++
    }
    store.close(handle)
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
  return { w, at, keeper, store, places, asked: () => asked, fill, wrongPages }
}

test("a file gets every page of the limit, again and again, and keeps what is in it", () => {
  const { store, places, fill, wrongPages } = world()
  // The map of a file this long is one page.
  for (let round = 0; round < 3; round++) {
    expect(fill("/a")).toEqual({ pages: LIMIT - 1, answer: -Errno.NOSPC })
    expect(wrongPages("/a", LIMIT - 1)).toBe(0)
    expect(check(store)).toEqual([])
    expect(store.unlink(ROOT_INO, "/a")).toBe(0)
  }
  expect(fill("/b", 7)).toEqual({ pages: 7, answer: PAGE })
  expect(places.used).toBeLessThan(LIMIT)
})

test("a stretch of places that nobody needs gives its memory back at once", () => {
  const places = new MemoryPlaces(LIMIT)
  const all = Array.from({ length: LIMIT }, (_, index) =>
    places.put(1, index, new Uint8Array(PAGE)),
  )
  const buffers = Array.from(new Set(all.map((place) => places.page(place).buffer)))
  const sizes = (): number[] => buffers.map(({ byteLength }) => byteLength)
  const [first, second] = sizes()
  all.slice(1).forEach((place) => places.free(place))
  expect(sizes()).toEqual([first!, 0])
  expect(second).toBeGreaterThan(0)
  places.free(all[0]!)
  expect(sizes()).toEqual([0, 0])
})

test("the Worker gives its memory back when files go", () => {
  const { store, keeper, places, fill } = world()
  fill("/a")
  expect(places.used).toBeGreaterThan(SIZES.pages)
  store.unlink(ROOT_INO, "/a")
  while (keeper.turn());
  expect([places.used, places.last]).toEqual([0, 0])
})

// Firefox throws nothing but this text.
const REFUSALS = [new RangeError("Array buffer allocation failed"), "out of memory"]
test.each(REFUSALS)("a browser without memory is a full disk, and loses nothing: %p", (refusal) => {
  const { store, places, fill, wrongPages } = world(new ShortPlaces(150, refusal))
  const { pages, answer } = fill("/a")
  expect(answer).toBe(-Errno.NOSPC)
  expect(pages).toBeGreaterThan(150)
  expect(places.used).toBe(150)
  expect(wrongPages("/a", pages)).toBe(0)
  expect(store.unlink(ROOT_INO, "/a")).toBe(0)
  expect(fill("/b", 100).pages).toBe(100)
  expect(check(store)).toEqual([])
})

test("a full table of files is an error at once", () => {
  const { store, asked } = world()
  let made = 0
  while (store.mkdir(ROOT_INO, `/d${made}`, 0o755) === 0) made++
  expect(store.mkdir(ROOT_INO, "/more", 0o755)).toBe(-Errno.NOSPC)
  expect(made).toBe(SIZES.inodes - 2)
  expect(asked()).toBe(2)
  store.rmdir(ROOT_INO, "/d0")
  expect(store.mkdir(ROOT_INO, "/more", 0o755)).toBe(0)
})

test("nothing waits for a save, and the root is the first file of its volume", () => {
  const { store, asked, fill } = world()
  fill("/a", 3)
  expect(store.isClean()).toBe(true)
  expect(store.sync()).toBe(0)
  expect(asked()).toBe(0)
  const [root, file] = ["/", "/a"].map((path) => {
    const stat = newStat()
    store.stat(ROOT_INO, path, true, stat)
    return stat
  })
  expect([root!.ino, file!.ino]).toEqual([ROOT_INO, ROOT_INO + 1])
  expect(root!.volume).toBe(file!.volume)
})

test("the Worker is needed before the last page is gone, and not for a few", async () => {
  const { w, at, store, fill } = world()
  const ending = new AbortController()
  let isNeeded = false
  const needed = untilNeeded(w, at, ending.signal).then(() => (isNeeded = true))
  // The page makes its own changes like this, and each wakes a disk Worker.
  store.lock.mayPark = false
  await store.whenTaken(() => store.mkdir(ROOT_INO, "/made", 0o755))
  expect(w[Head.DISK_WAKE]).toBe(1)
  store.lock.mayPark = true
  fill("/small", SIZES.pages / 2)
  await Bun.sleep(1)
  expect(isNeeded).toBe(false)
  fill("/more", SIZES.pages / 4)
  expect(w[Head.PAGES_LEFT]).toBeGreaterThan(0)
  await needed
})

test("a full table of files needs the Worker too, also while there are pages enough", async () => {
  const { w, at, store, keeper } = world()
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
  await needed
  keeper.turn()
  const answer = Head.LOADS + PROGRAMS * LoadField.WORDS
  expect(w[answer + LoadField.STATE]).toBe(LoadState.DONE)
  expect(w[answer + LoadField.ERRNO]).toBe(-Errno.NOSPC)
})

test("a page that ends stops the wait for a need, and the Worker", async () => {
  const { w, at, keeper } = world()
  const ending = new AbortController()
  const needed = untilNeeded(w, at, ending.signal)
  ending.abort()
  await needed
  keeper.run(() => expect.unreachable("it sleeps"))
  const other = world()
  let sleeps = 0
  other.keeper.run(() => {
    sleeps++
    letGo(other.w)
  })
  expect(sleeps).toBe(1)
})
