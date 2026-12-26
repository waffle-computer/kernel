/** Files of a page without a volume, with the Worker that keeps them played in the same thread. */
import { expect, test } from "bun:test"
import { askLoad, runDisk } from "../../../store/disk/disk-loop.ts"
import { FileInMemory } from "../../../store/disk/memory-file.ts"
import { openInMemory } from "../../../store/disk/volume.ts"
import {
  formatInMemory,
  memoryLimit,
  type Starter,
  startWhenNeeded,
} from "../../../kernel/page/memory-files.ts"
import { WorkerStarts } from "../../../kernel/worker-starts.ts"
import {
  check,
  Files,
  FIRST_VOLUME,
  Head,
  kernelLayout,
  type Layout,
  LOAD_NAMES,
  LOAD_ROOM,
  LoadField,
  LoadState,
  layoutOf,
  newMemory,
  newStat,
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
/** For many files at once. */
const MORE = { inodes: 1024, dentries: 4096, handles: 16, pages: 1024 }
/** The shared pages have room for less than a third of this. */
const LIMIT = 400
/** 16 MiB, which is several parts of the file. */
const LARGE_LIMIT = 4096
/** The volume's own lists and its log, in parts of 1 MiB. */
const MOST_WHEN_EMPTY = 5 << 20
/** What the lists of the volume may take of the limit, and what programs may have written since the last look. */
const LEEWAY = 40
const newRoom = (): Room => ({
  kind: RoomKind.OTHER,
  blocks: 0,
  free: 0,
  available: 0,
  files: 0,
  freeFiles: 0,
})
const MAKE = OpenFlag.CREAT | OpenFlag.READ | OpenFlag.WRITE

/** The Worker comes with the first question, and finds what was made before that. */
function world(file = new FileInMemory(), limit = LIMIT, sizes = SIZES) {
  const at = layoutOf(sizes)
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
  let syncs = 0
  store.onSync = () => {
    syncs++
    return keeper().commit()
  }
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
  const counts = () => ({ asked, syncs })
  return { w, at, memory, keeper, store, file, counts, fill, wrongPages }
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
  // Room for deletions is for a device that others use too.
  expect(keeper().lacksAside).toBe(false)
})

/** The same numbers in each run. */
function numbers(): (below: number) => number {
  let state = 1
  return (below) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0
    return (state >>> 8) % below
  }
}
/** Beside the contents: the volume's lists and its log, and what goes only with the next save. */
const MOST_BESIDE = 8 << 20
test.each([1, 7])(
  "many files that go leave no memory behind for one that stays: 1 page and %p",
  (going) => {
    const { store, keeper, file } = world(new FileInMemory(), LARGE_LIMIT, MORE)
    const page = new Uint8Array(PAGE).fill(7)
    const wanted = LARGE_LIMIT / 2
    const pagesOfRound = 256
    let kept = 0
    for (let round = 0; kept < wanted; round++) {
      const [stays, goes] = [`/s${round}`, `/g${round}`].map((path) =>
        store.open(ROOT_INO, path, MAKE, 0o644),
      ) as [number, number]
      for (let i = 0; i < pagesOfRound; i++) {
        if (i % (going + 1) === 0) {
          expect(store.write(stays, page, -1)).toBe(PAGE)
          kept++
        } else expect(store.write(goes, page, -1)).toBe(PAGE)
      }
      store.close(stays)
      store.close(goes)
      keeper().commit()
      expect(store.unlink(ROOT_INO, `/g${round}`)).toBe(0)
      expect(file.used).toBeLessThan(kept * PAGE + MOST_BESIDE)
    }
  },
)
test("a file whose pages are far apart comes back whole, with few questions", () => {
  const { store, keeper, counts, fill } = world(new FileInMemory(), LARGE_LIMIT, MORE)
  const files = 3200
  const pathOf = (i: number): string => `/d${i >> 6}/f${i}`
  for (let i = 0; i < files; i++) {
    if (i % 64 === 0) expect(store.mkdir(ROOT_INO, `/d${i >> 6}`, 0o755)).toBe(0)
    expect(fill(pathOf(i), 1).pages).toBe(1)
  }
  keeper().commit()
  for (let i = 0; i < files; i += 2) expect(store.unlink(ROOT_INO, pathOf(i))).toBe(0)
  keeper().commit()
  const pages = files / 4
  expect(fill("/a", pages).pages).toBe(pages)
  // Pushes it out of shared memory.
  fill("/b", MORE.pages)
  const before = counts().asked
  const handle = store.open(ROOT_INO, "/a", OpenFlag.READ, 0)
  const step = 16
  const into = new Uint8Array(step * PAGE)
  for (let first = 0; first < pages; first += step) {
    expect(store.read(handle, into, first * PAGE)).toBe(into.length)
    const seen = Array.from({ length: step }, (_, i) => into[i * PAGE])
    expect(seen).toEqual(Array.from(seen, (_, i) => (first + i) % 251))
  }
  expect(counts().asked - before).toBeLessThanOrEqual(pages / step)
})
test("files that come and go at random never take much more memory than they may have", () => {
  const { store, keeper, file, fill } = world(new FileInMemory(), LARGE_LIMIT, MORE)
  const below = numbers()
  const there: string[] = []
  let peak = 0
  for (let made = 0; made < 12_000; made++) {
    const path = `/d${made >> 6}/f${made}`
    if (made % 64 === 0) expect(store.mkdir(ROOT_INO, `/d${made >> 6}`, 0o755)).toBe(0)
    expect(fill(path, 1).pages).toBe(1)
    there.push(path)
    if (there.length < 0.8 * LARGE_LIMIT) continue
    for (let gone = there.length >> 1; gone > 0; gone--) {
      const [one] = there.splice(below(there.length), 1)
      expect(store.unlink(ROOT_INO, one!)).toBe(0)
    }
    keeper().commit()
    peak = Math.max(peak, file.used)
  }
  expect(peak).toBeLessThan(LARGE_LIMIT * PAGE + MOST_BESIDE / 2)
  expect(check(store)).toEqual([])
})

test("one question brings more pages back than a disk would be asked for at once", () => {
  const { store, keeper, fill, counts } = world()
  const pages = SIZES.pages / 2
  fill("/a", pages)
  fill("/b", SIZES.pages * 2)
  const stat = newStat()
  expect(store.stat(ROOT_INO, "/a", true, stat)).toBe(0)
  const before = { ...counts(), loaded: keeper().loaded }
  expect(store.loader!.load(stat.row, 0, pages)).toBe(0)
  expect(counts().asked - before.asked).toBe(1)
  expect(keeper().loaded - before.loaded).toBe(pages)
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
  const { store, keeper, fill, wrongPages } = world(new FileInMemory(make), LARGE_LIMIT)
  const before = fill("/a", SIZES.pages)
  isEmpty = true
  const { answer, pages } = fill("/b")
  expect([before.pages, answer]).toEqual([SIZES.pages, -Errno.NOSPC])
  expect(pages).toBeLessThan(LARGE_LIMIT / 4)
  // Both errors mean that there is no more room, and not that something broke.
  expect(keeper().refusal).toBe(Errno.NOSPC)
  expect(wrongPages("/a", SIZES.pages) + wrongPages("/b", pages)).toBe(0)
  isEmpty = false
  expect(store.unlink(ROOT_INO, "/a")).toBe(0)
  expect(check(store)).toEqual([])
})

test("programs hear about the same room before the Worker is there and after", () => {
  const { store, keeper, fill, counts } = world(new FileInMemory(), LARGE_LIMIT)
  const room = newRoom()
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
  expect([taken(), counts().asked]).toEqual([32, 0])
  fill("/b", 1000)
  expect(counts().asked).toBeGreaterThan(0)
  keeper().commit()
  expect(Math.abs(taken() - 1032)).toBeLessThan(LEEWAY)
  expect(fill("/c").answer).toBe(-Errno.NOSPC)
  keeper().commit()
  taken()
  expect(room.free).toBeLessThan(LEEWAY)
})

/** Fewer pages than the Worker would be needed for. */
const SMALL_LIMIT = 24
/** The page of a file's map counts too, as long as the disk Worker hasn't got it. */
const MAPS = 2
test.each([
  ["/a", "/run/b"],
  ["/run/b", "/a"],
])("a small limit is for all files together: %s and then %s", (first, second) => {
  const { store, fill, wrongPages } = world(new FileInMemory(), SMALL_LIMIT)
  store.mkdir(ROOT_INO, "/run", 0o755)
  expect(new Volumes(store).mount("/run", { pages: SMALL_LIMIT })).toBeGreaterThan(0)
  expect(fill(first, 10)).toEqual({ pages: 10, answer: PAGE })
  for (let round = 0; round < 3; round++) {
    const { pages, answer } = fill(second)
    expect(answer).toBe(-Errno.NOSPC)
    expect(pages).toBeLessThanOrEqual(SMALL_LIMIT - 10)
    expect(pages).toBeGreaterThanOrEqual(SMALL_LIMIT - 10 - MAPS)
    const room = newRoom()
    for (const volume of [FIRST_VOLUME, 1]) {
      store.room(volume, room)
      expect([room.blocks, room.available <= MAPS]).toEqual([SMALL_LIMIT, true])
    }
    expect(wrongPages(first, 10) + wrongPages(second, pages)).toBe(0)
    expect(store.unlink(ROOT_INO, second)).toBe(0)
  }
  // What one has given back is there for the other.
  fill(second)
  expect(store.unlink(ROOT_INO, second)).toBe(0)
  expect(store.unlink(ROOT_INO, first)).toBe(0)
  expect(fill(second).pages).toBeGreaterThanOrEqual(SMALL_LIMIT - MAPS)
  expect(check(store)).toEqual([])
})
test("pages that the Worker is just taking over still count, for `df` and for whoever writes meanwhile", () => {
  let meanwhile = (): void => {}
  class Watched extends FileInMemory {
    override write(...given: Parameters<FileInMemory["write"]>): number {
      const work = meanwhile
      meanwhile = () => {}
      work()
      return super.write(...given)
    }
  }
  const { store, fill, keeper } = world(new Watched(), SMALL_LIMIT)
  keeper().commit()
  const { pages } = fill("/a", SMALL_LIMIT - 10)
  const other = store.open(ROOT_INO, "/b", MAKE, 0o644)
  const waits = new Error("it waits for the Worker")
  const { loader } = store
  const seen: unknown[] = []
  meanwhile = () => {
    const room = newRoom()
    store.room(FIRST_VOLUME, room)
    seen.push(room.free <= SMALL_LIMIT - pages, room.available <= SMALL_LIMIT - pages)
    const wait = (): never => {
      throw waits
    }
    store.loader = { load: wait, names: wait, room: wait }
    expect(() => {
      for (let at = 0; at < SMALL_LIMIT; at++) store.write(other, new Uint8Array(PAGE), at * PAGE)
    }).toThrow(waits)
    store.loader = loader
    store.room(FIRST_VOLUME, room)
    seen.push(room.free)
  }
  keeper().commit()
  expect(seen).toEqual([true, true, 0])
  // Nothing was counted twice for good.
  store.close(other)
  keeper().commit()
  expect(store.unlink(ROOT_INO, "/b")).toBe(0)
  expect(fill("/b").pages).toBeGreaterThanOrEqual(SMALL_LIMIT - pages - MAPS)
  expect(check(store)).toEqual([])
})
test("a file at the limit can still be changed and made shorter", () => {
  const { store, fill, keeper, counts } = world(new FileInMemory(), SMALL_LIMIT)
  const { pages } = fill("/a")
  keeper().commit()
  const handle = store.open(ROOT_INO, "/a", OpenFlag.WRITE, 0)
  // Nothing can make room for one more, so nobody has to look.
  const { asked, syncs } = counts()
  expect(store.write(handle, new Uint8Array(PAGE), SMALL_LIMIT * PAGE)).toBe(-Errno.NOSPC)
  expect(counts()).toEqual({ asked, syncs })
  for (let index = 0; index < pages; index++)
    expect(store.write(handle, new Uint8Array(1), index * PAGE)).toBe(1)
  expect(counts()).toEqual({ asked, syncs })
  expect(store.truncate(handle, PAGE + 1)).toBe(0)
  keeper().commit()
  expect(store.write(handle, new Uint8Array(PAGE), 2 * PAGE)).toBe(PAGE)
})
test("a limit that no word of the tables can hold is none", () => {
  const limit = memoryLimit({ memoryPages: 2 ** 41 })
  const { store, fill, keeper } = world(new FileInMemory(), limit)
  store.mkdir(ROOT_INO, "/run", 0o755)
  expect(new Volumes(store).mount("/run", { pages: limit })).toBeGreaterThan(0)
  const look = (): void => {
    const room = newRoom()
    for (const volume of [FIRST_VOLUME, 1]) {
      store.room(volume, room)
      expect(room.blocks).toBe(limit)
      // The Worker keeps something back for its own lists.
      expect(room.free).toBeGreaterThan(limit * 0.99)
      expect(room.available).toBeGreaterThan(limit * 0.99)
      expect(room.free).toBeLessThanOrEqual(limit)
    }
  }
  look()
  for (const path of ["/a", "/run/b"]) expect(fill(path, 10)).toEqual({ pages: 10, answer: PAGE })
  look()
  keeper().commit()
  look()
})

test("nothing waits for a save, and nothing is called saved", () => {
  const { store, counts, fill } = world()
  fill("/a", 3)
  expect(store.sync()).toBe(0)
  expect(counts()).toEqual({ asked: 0, syncs: 0 })
  const at = kernelLayout()
  const memory = newMemory(at)
  formatInMemory(memory, at, LIMIT)
  expect(new Files(memory, at, PROGRAMS).isDurable).toBe(false)
})

/** Resolves when the page would start its Worker. */
const needed = (w: Int32Array, at: Layout, signal = new AbortController().signal): Promise<true> =>
  startWhenNeeded<true>(w, at, signal, {
    start: () => Promise.resolve(true),
    isPossible: () => true,
    wake: () => Promise.resolve(),
  })

test("the Worker is needed before the last page is gone, and not for a few", async () => {
  const { w, at, store, fill } = world()
  let isNeeded = false
  const starting = needed(w, at).then(() => (isNeeded = true))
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
  await starting
})

test("a full table of files needs the Worker too, also while there are pages enough", async () => {
  const { w, at, store } = world()
  const waits = new Error("it waits")
  const waitForEver = (): never => {
    throw waits
  }
  const askRoom = (pages: number): number => askLoad(w, PROGRAMS, 0, LOAD_ROOM, pages, waitForEver)
  store.loader = { load: waitForEver, names: waitForEver, room: askRoom }
  const starting = needed(w, at)
  const fillTable = (): void => {
    for (let made = 0; store.mkdir(ROOT_INO, `/d${made}`, 0o755) === 0; made++);
  }
  expect(fillTable).toThrow(waits)
  expect(w[Head.PAGES_LEFT]).toBeGreaterThan(SIZES.pages / 2)
  expect(w[Head.LOADS + PROGRAMS * LoadField.WORDS + LoadField.STATE]).toBe(LoadState.ASKED)
  await starting
})

/** A page whose Worker can't begin `failures` times, and a program that asks for room again as soon as it hears that there is none. */
async function failingStarts(failures: number, isOver = false) {
  const { w, at } = world()
  const state = Head.LOADS + PROGRAMS * LoadField.WORDS + LoadField.STATE
  const ask = (): void => {
    Atomics.store(w, state, LoadState.ASKED)
    Atomics.add(w, Head.DISK_WAKE, 1)
    Atomics.notify(w, Head.DISK_WAKE)
  }
  const answers: number[] = []
  let starts = 0
  const pauses = new WorkerStarts()
  if (isOver) pauses.giveUp()
  const starter: Starter<true> = {
    async start() {
      if (++starts > failures) return true
      pauses.failed(new Error("no Worker"))
      return undefined
    },
    isPossible: () => pauses.isPossible,
    async wake() {
      expect(Atomics.load(w, state)).toBe(LoadState.DONE)
      answers.push(w[state - LoadField.STATE + LoadField.ERRNO]!)
      // It writes less for a while, and then more again.
      setTimeout(ask, 50)
    },
  }
  const ending = new AbortController()
  const starting = startWhenNeeded(w, at, ending.signal, starter)
  ask()
  return { starting, answers, starts: () => starts, end: () => ending.abort("the end") }
}
test("while no Worker can begin, whoever asks hears that there is no room, and another one is tried later", async () => {
  const started = performance.now()
  const { starting, answers, starts } = await failingStarts(2)
  expect(await starting).toBe(true)
  expect(starts()).toBe(3)
  // Each pause is as long as it takes for several answers.
  expect(answers.length).toBeGreaterThan(2)
  expect(new Set(answers)).toEqual(new Set([-Errno.NOSPC]))
  expect(performance.now() - started).toBeGreaterThan(700)
})
test("when no Worker can be started any more, none is tried, and everybody still gets an answer", async () => {
  const { starting, answers, starts, end } = await failingStarts(Infinity, true)
  while (answers.length < 8) await Bun.sleep(10)
  expect(starts()).toBe(1)
  end()
  expect(await starting.catch(String)).toBe("the end")
})

test("a small limit needs the Worker as soon as it is reached, because something may have been deleted", async () => {
  const { w, at, store, fill } = world(new FileInMemory(), SMALL_LIMIT)
  const waits = new Error("it waits")
  const waitForEver = (): never => {
    throw waits
  }
  const askRoom = (pages: number): number => askLoad(w, PROGRAMS, 0, LOAD_ROOM, pages, waitForEver)
  store.loader = { load: waitForEver, names: waitForEver, room: askRoom }
  const starting = needed(w, at)
  expect(() => fill("/a")).toThrow(waits)
  await starting
})

test("a call that waits for a save needs the Worker too", async () => {
  const { w, at, store } = world()
  const starting = needed(w, at)
  store.askSync()
  await starting
})

test("while no Worker can begin, a call that waits for a save hears that there is no room", async () => {
  const { w, at, store } = world()
  const ending = new AbortController()
  const woken = Promise.withResolvers<void>()
  const starting = startWhenNeeded(w, at, ending.signal, {
    start: () => Promise.resolve(undefined),
    isPossible: () => false,
    wake: async () => woken.resolve(),
  })
  const ticket = store.askSync()
  await woken.promise
  expect(w[Head.SYNC_DONE]).toBe(ticket)
  expect(store.waitSync(ticket)).toBe(-Errno.NOSPC)
  ending.abort("the end")
  expect(await starting.catch(String)).toBe("the end")
})

test("a page that ends stops the wait for a need, and the Worker", async () => {
  const { w, at, keeper, file } = world()
  const ending = new AbortController()
  const starting = needed(w, at, ending.signal)
  ending.abort("the end")
  expect(await starting.catch(String)).toBe("the end")
  const isOver = Promise.withResolvers<void>()
  const giveLockBack = (): Promise<never> => {
    isOver.resolve()
    return new Promise(() => {})
  }
  const takeLock = (): Promise<void> => Promise.resolve()
  const sleep = (): never => expect.unreachable("it sleeps")
  void runDisk({ w, at, owner: KEEPER, disk: keeper(), file, sleep, takeLock, giveLockBack })
  await isOver.promise
})
