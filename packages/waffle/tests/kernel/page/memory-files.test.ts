/** Files of a page without a volume, with the Worker that keeps them played in the same thread. */
import { afterAll, expect, test } from "bun:test"
import { runDisk } from "../../../store/disk/disk-loop.ts"
import { FileInMemory } from "../../../store/disk/memory-file.ts"
import { openInMemory } from "../../../store/disk/volume.ts"
import {
  formatInMemory,
  memoryLimit,
  type Starter,
  startWhenNeeded,
} from "../../../kernel/page/memory-files.ts"
import type { PageFiles } from "../../../kernel/page/page-files.ts"
import { WorkerStarts } from "../../../kernel/worker-starts.ts"
import { Making } from "../../../kernel/core/making.ts"
import { Programs } from "../../store/programs.ts"
import { check } from "../audit/store.ts"
import { DISK_OWNER } from "../../../kernel/tables/layout.ts"
import {
  Durable,
  Head,
  type Layout,
  LOAD_ROOM,
  LoadField,
  LoadState,
  PAGE,
} from "../../../kernel/tables/store.ts"
import { FileType, newStat, OpenFlag, Errno } from "../../../kernel/tables/files.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { diskSide } from "../disk-side.ts"
import { AT_CWD, WORKER } from "../world.ts"
import { memoryFor } from "./api/memory.ts"
import { Beside, workerOn } from "./beside.ts"
import { pageTables } from "./page-store.ts"
import { PlayedClock } from "./played.ts"
import { ProgramCalls } from "./program-calls.ts"
import { chooseForFile } from "../scene.ts"

await chooseForFile(afterAll)

/** A Worker that asks without a program. */
const ASKER = 1
const KEEPER = DISK_OWNER + 1
const FEW = { processes: 32, pipes: 16, blocks: 32 }
const SIZES = { ...FEW, rows: 64, pages: 128 }
/** For many files at once. */
const MORE = { ...FEW, rows: 1024, pages: 1024 }
/** The shared pages have room for less than a third of this. */
const LIMIT = 400
/** 16 MiB, which is several parts of the file. */
const LARGE_LIMIT = 4096
/** The volume's own lists and its log, in parts of 1 MiB. */
const MOST_WHEN_EMPTY = 5 << 20
/** What the lists of the volume may take of the limit, and what programs may have written since the last look. */
const LEEWAY = 40
const MAKE = OpenFlag.CREAT | OpenFlag.READ | OpenFlag.WRITE
/** What `statfs` says of files in memory, and how much of its answer is looked at. */
const TMPFS = 0x01021994
const STATFS_BYTES = 88
const Statfs = { TYPE: 0, BLOCKS: 8, FREE: 16, AVAILABLE: 24 } as const

/** The Worker comes with the first question, and finds what was made before that. */
function world(file = new FileInMemory(), limit = LIMIT, sizes = SIZES) {
  const at = kernelLayout(sizes)
  const { memory, core } = memoryFor(at)
  formatInMemory(memory, at, limit)
  const w = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  let disk: ReturnType<typeof openInMemory> | undefined
  const { make } = diskSide(memory, at)
  const keeper = () => (disk ??= openInMemory(memory, at, file, limit, make))
  let asked = 0
  const answer = (): void => {
    asked++
    keeper().serveLoads()
  }
  /** Asks for the first `count` pages of a file, as a thread of a Worker does, and says what the disk answers. */
  const bring = (ino: number, count: number): number => {
    const row = Head.LOADS + ASKER * LoadField.WORDS
    w[row + LoadField.INODE] = ino
    w[row + LoadField.FIRST] = 0
    w[row + LoadField.COUNT] = count
    Atomics.store(w, row + LoadField.STATE, LoadState.ASKED)
    answer()
    expect(Atomics.load(w, row + LoadField.STATE)).toBe(LoadState.DONE)
    return w[row + LoadField.ERRNO]!
  }
  let syncs = 0
  const commit = (): number => {
    syncs++
    return keeper().commit()
  }
  const store = new Programs(workerOn(memory, at, WORKER, []))
  store.onSync = commit
  store.onLoad = answer
  /** Adds pages until there is no room, or there are `most`. Each says which one it is. */
  const fill = (path: string, most = Infinity): { pages: number; answer: number } => {
    const handle = store.open(path, MAKE, 0o644)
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
    const handle = store.open(path, OpenFlag.READ, 0)
    const page = new Uint8Array(PAGE)
    let wrong = 0
    for (let index = 0; index < pages; index++) {
      const isWhole = store.read(handle, page, index * PAGE) === PAGE
      if (!isWhole || page.some((byte) => byte !== index % 251)) wrong++
    }
    store.close(handle)
    return wrong
  }
  const beside = new Beside(memory, at)
  let looker: ProgramCalls | undefined
  /** What `statfs` says of the volume in which this is. */
  const room = (path: string) => {
    looker ??= new ProgramCalls(beside.world, beside.newProcess())
    const errno = looker.call("path_statfs", AT_CWD, 1, path, STATFS_BYTES)
    if (errno < 0) throw new Error(`no room is known for ${path}: ${errno}`)
    const view = new DataView(looker.result(STATFS_BYTES).buffer)
    const [blocks, free, available] = [Statfs.BLOCKS, Statfs.FREE, Statfs.AVAILABLE].map((field) =>
      Number(view.getBigUint64(field, true)),
    ) as [number, number, number]
    return { type: view.getUint32(Statfs.TYPE, true), blocks, free, available }
  }
  const mount = (path: string, pages: number): void =>
    expect(
      store.make(
        { kind: Making.DIRECTORY, path },
        { kind: Making.MOUNT, path, mode: 0o755, pages },
      ),
    ).toBe(0)
  const counts = () => ({ asked, syncs })
  return {
    w,
    at,
    memory,
    core,
    keeper,
    store,
    file,
    bring,
    counts,
    fill,
    wrongPages,
    room,
    mount,
  }
}

test("files have the limit again and again, and keep what is in them", () => {
  const { store, fill, wrongPages } = world()
  for (let round = 0; round < 3; round++) {
    const { pages, answer } = fill("/a")
    expect(answer).toBe(-Errno.NOSPC)
    expect(Math.abs(pages - LIMIT)).toBeLessThan(LEEWAY)
    expect(wrongPages("/a", pages)).toBe(0)
    expect(check(store)).toEqual([])
    expect(store.unlink("/a")).toBe(0)
  }
})

test("the Worker gives its memory back when files go", () => {
  const { store, keeper, file, fill } = world(new FileInMemory(), LARGE_LIMIT)
  fill("/a", LARGE_LIMIT / 2)
  expect(file.used).toBeGreaterThan((LARGE_LIMIT / 4) * PAGE)
  store.unlink("/a")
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
        store.open(path, MAKE, 0o644),
      ) as [number, number]
      let [staying, leaving] = [0, 0]
      for (let i = 0; i < pagesOfRound; i++) {
        const isKept = i % (going + 1) === 0
        const place = isKept ? staying++ : leaving++
        expect(store.write(isKept ? stays : goes, page, place * PAGE)).toBe(PAGE)
      }
      kept += staying
      store.close(stays)
      store.close(goes)
      keeper().commit()
      expect(store.unlink(`/g${round}`)).toBe(0)
      expect(file.used).toBeLessThan(kept * PAGE + MOST_BESIDE)
    }
  },
)
test("a file whose pages are far apart comes back whole, with few questions", () => {
  const { store, keeper, counts, fill } = world(new FileInMemory(), LARGE_LIMIT, MORE)
  const files = 3200
  const pathOf = (i: number): string => `/d${i >> 6}/f${i}`
  for (let i = 0; i < files; i++) {
    if (i % 64 === 0) expect(store.mkdir(`/d${i >> 6}`, 0o755)).toBe(0)
    expect(fill(pathOf(i), 1).pages).toBe(1)
  }
  keeper().commit()
  for (let i = 0; i < files; i += 2) expect(store.unlink(pathOf(i))).toBe(0)
  keeper().commit()
  const pages = files / 4
  expect(fill("/a", pages).pages).toBe(pages)
  // Pushes it out of shared memory.
  fill("/b", MORE.pages)
  const before = counts().asked
  const handle = store.open("/a", OpenFlag.READ, 0)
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
    if (made % 64 === 0) expect(store.mkdir(`/d${made >> 6}`, 0o755)).toBe(0)
    expect(fill(path, 1).pages).toBe(1)
    there.push(path)
    if (there.length < 0.8 * LARGE_LIMIT) continue
    for (let gone = there.length >> 1; gone > 0; gone--) {
      const [one] = there.splice(below(there.length), 1)
      expect(store.unlink(one!)).toBe(0)
    }
    keeper().commit()
    peak = Math.max(peak, file.used)
  }
  expect(peak).toBeLessThan(LARGE_LIMIT * PAGE + MOST_BESIDE / 2)
  expect(check(store)).toEqual([])
})

test("one question brings more pages back than a disk would be asked for at once", () => {
  const { store, keeper, fill, bring, counts } = world()
  const pages = SIZES.pages / 2
  fill("/a", pages)
  fill("/b", SIZES.pages * 2)
  const stat = newStat()
  expect(store.stat("/a", true, stat)).toBe(0)
  const before = { ...counts(), loaded: keeper().loaded }
  expect(bring(stat.row, pages)).toBe(0)
  expect(counts().asked - before.asked).toBe(1)
  expect(keeper().loaded - before.loaded).toBe(pages)
})

test("a volume that is mounted has as much room as the page allows", () => {
  const { fill, wrongPages, mount } = world()
  const pages = SIZES.pages * 2
  mount("/m", LIMIT)
  expect(fill("/m/a", pages).pages).toBe(pages)
  expect(wrongPages("/m/a", pages)).toBe(0)
})

test("there can be more files, and files with a map of their pages, than shared memory has room for", () => {
  const { store, fill, wrongPages } = world()
  const many = SIZES.rows * 4
  // Whoever leaves memory does so with its directory.
  for (let i = 0; i < many; i++) {
    if (i % 16 === 0) expect(store.mkdir(`/d${i / 16}`, 0o755)).toBe(0)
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
  expect(store.unlink("/a")).toBe(0)
  expect(check(store)).toEqual([])
})

test("programs hear about the same room before the Worker is there and after", () => {
  const { keeper, fill, counts, room } = world(new FileInMemory(), LARGE_LIMIT)
  const taken = (): number => {
    const { free, ...seen } = room("/")
    expect(seen).toEqual({ type: TMPFS, blocks: LARGE_LIMIT, available: free })
    return LARGE_LIMIT - free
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
  expect(LARGE_LIMIT - taken()).toBeLessThan(LEEWAY)
})

/** Fewer pages than the Worker would be needed for. */
const SMALL_LIMIT = 24
/** The page of a file's map counts too, as long as the disk Worker hasn't got it. */
const MAPS = 2
test.each([
  ["/a", "/run/b"],
  ["/run/b", "/a"],
])("a small limit is for all files together: %s and then %s", (first, second) => {
  const { store, fill, wrongPages, room, mount } = world(new FileInMemory(), SMALL_LIMIT)
  mount("/run", SMALL_LIMIT)
  expect(fill(first, 10)).toEqual({ pages: 10, answer: PAGE })
  for (let round = 0; round < 3; round++) {
    const { pages, answer } = fill(second)
    expect(answer).toBe(-Errno.NOSPC)
    expect(pages).toBeLessThanOrEqual(SMALL_LIMIT - 10)
    expect(pages).toBeGreaterThanOrEqual(SMALL_LIMIT - 10 - MAPS)
    for (const volume of ["/", "/run"]) {
      const { blocks, available } = room(volume)
      expect([blocks, available <= MAPS]).toEqual([SMALL_LIMIT, true])
    }
    expect(wrongPages(first, 10) + wrongPages(second, pages)).toBe(0)
    expect(store.unlink(second)).toBe(0)
  }
  // What one has given back is there for the other.
  fill(second)
  expect(store.unlink(second)).toBe(0)
  expect(store.unlink(first)).toBe(0)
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
  const { store, fill, keeper, room } = world(new Watched(), SMALL_LIMIT)
  keeper().commit()
  const { pages } = fill("/a", SMALL_LIMIT - 10)
  const other = store.open("/b", MAKE, 0o644)
  const [SAVE, OTHER] = ["it waits for a save", "it asks the Worker for room, names or pages"]
  const { onLoad, onSync } = store
  const seen: unknown[] = []
  meanwhile = () => {
    const { free, available } = room("/")
    seen.push(free <= SMALL_LIMIT - pages, available <= SMALL_LIMIT - pages)
    store.onSync = () => {
      throw new Error(SAVE)
    }
    store.onLoad = () => {
      throw new Error(OTHER)
    }
    // An error here would be lost in the save that is under way.
    try {
      for (let at = 0; at < SMALL_LIMIT; at++) store.write(other, new Uint8Array(PAGE), at * PAGE)
    } catch (error) {
      seen.push((error as Error).message)
    }
    store.onLoad = onLoad
    store.onSync = onSync
    seen.push(room("/").free)
  }
  keeper().commit()
  expect(seen).toEqual([true, true, SAVE, 0])
  // Nothing was counted twice for good.
  store.close(other)
  keeper().commit()
  expect(store.unlink("/b")).toBe(0)
  expect(fill("/b").pages).toBeGreaterThanOrEqual(SMALL_LIMIT - pages - MAPS)
  expect(check(store)).toEqual([])
})
test("a file at the limit can still be changed and made shorter", () => {
  const { store, fill, keeper, counts } = world(new FileInMemory(), SMALL_LIMIT)
  const { pages } = fill("/a")
  keeper().commit()
  const handle = store.open("/a", OpenFlag.WRITE, 0)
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
  const { fill, keeper, room, mount } = world(new FileInMemory(), limit)
  mount("/run", limit)
  const look = (): void => {
    for (const volume of ["/", "/run"]) {
      const { blocks, free, available } = room(volume)
      expect(blocks).toBe(limit)
      // The Worker keeps something back for its own lists.
      expect(free).toBeGreaterThan(limit * 0.99)
      expect(available).toBeGreaterThan(limit * 0.99)
      expect(free).toBeLessThanOrEqual(limit)
    }
  }
  look()
  for (const path of ["/a", "/run/b"]) expect(fill(path, 10)).toEqual({ pages: 10, answer: PAGE })
  look()
  keeper().commit()
  look()
})

test("nothing waits for a save, and nothing is called saved", () => {
  const all = world()
  const { store, counts, fill } = all
  fill("/a", 3)
  expect(store.sync()).toBe(0)
  expect(counts()).toEqual({ asked: 0, syncs: 0 })
  expect(filesOf(all).w[Head.DURABLE]).not.toBe(Durable.DISK)
})
/** What the page has of the same files. */
function filesOf({ memory, at, core }: ReturnType<typeof world>): PageFiles {
  return pageTables(at, { memory, core }).files
}

/** Resolves when the page would start its Worker. */
const needed = (w: Int32Array, at: Layout, signal = new AbortController().signal): Promise<true> =>
  startWhenNeeded<true>(w, at, signal, {
    start: () => Promise.resolve(true),
    isPossible: () => true,
    wake: () => Promise.resolve(),
  })

test("the Worker is needed before the last page is gone, and not for a few", async () => {
  const all = world()
  const { w, at, fill } = all
  let isNeeded = false
  const starting = needed(w, at).then(() => (isNeeded = true))
  const files = filesOf(all)
  const places = files.inRust!.placesOf(files)
  expect(await places.patient(() => places.makeDirs("/made"))).toBe(0)
  const made = newStat()
  expect(all.store.stat("/made", false, made)).toBe(0)
  expect(made.type).toBe(FileType.DIR)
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
  let [asked, first] = [0, 0]
  const waitForEver = (load: number): never => {
    asked = load
    first = w[asked + LoadField.FIRST]!
    throw waits
  }
  store.onLoad = waitForEver
  const starting = needed(w, at)
  const fillTable = (): void => {
    for (let made = 0; store.mkdir(`/d${made}`, 0o755) === 0; made++);
  }
  expect(fillTable).toThrow(waits)
  expect(w[Head.PAGES_LEFT]).toBeGreaterThan(SIZES.pages / 2)
  expect(first).toBe(LOAD_ROOM)
  // The call was cut off here, and has taken its question back. A program in a Worker would still wait.
  Atomics.store(w, asked + LoadField.STATE, LoadState.ASKED)
  await starting
})

/** A page whose Worker can't begin `failures` times, and a program that asks for room again as soon as it hears that there is none. */
async function failingStarts(failures: number, isOver = false) {
  const { w, at } = world()
  const state = Head.LOADS + ASKER * LoadField.WORDS + LoadField.STATE
  const ask = (): void => {
    Atomics.store(w, state, LoadState.ASKED)
    Atomics.add(w, Head.DISK_WAKE, 1)
    Atomics.notify(w, Head.DISK_WAKE)
  }
  const answers: number[] = []
  let starts = 0
  const pauses = new WorkerStarts()
  const clock = new PlayedClock()
  const ending = new AbortController()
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
      // The next request comes 50 ms later on the page's clock.
      clock.now += 50
      if (isOver && answers.length === 8) return ending.abort("the end")
      if (answers.length > 15) throw new Error("the Worker was never retried")
      ask()
    },
  }
  try {
    const starting = startWhenNeeded(w, at, ending.signal, starter)
    ask()
    if (isOver) await expect(starting).rejects.toBe("the end")
    else expect(await starting).toBe(true)
    return { starts, answers }
  } finally {
    clock.end()
  }
}
test("while no Worker can begin, whoever asks hears that there is no room, and another one is tried later", async () => {
  const { answers, starts } = await failingStarts(2)
  expect(starts).toBe(3)
  // Five requests during the first pause of 250 ms and ten during the second.
  expect(answers).toEqual(Array<number>(15).fill(-Errno.NOSPC))
})
test("when no Worker can be started any more, none is tried, and everybody still gets an answer", async () => {
  const { answers, starts } = await failingStarts(Infinity, true)
  expect(starts).toBe(1)
  expect(answers).toEqual(Array<number>(8).fill(-Errno.NOSPC))
})

test("a small limit needs the Worker as soon as it is reached, because something may have been deleted", async () => {
  const { w, at, store, fill } = world(new FileInMemory(), SMALL_LIMIT)
  const waits = new Error("it waits")
  const waitForEver = (): never => {
    throw waits
  }
  store.onLoad = store.onSync = waitForEver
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

test("a page without storage lists twenty thousand names with four thousand rows", () => {
  const { store, keeper } = world(new FileInMemory(), LARGE_LIMIT, { ...MORE, rows: 4096 })
  expect(store.mkdir("/many", 0o755)).toBe(0)
  const total = 20_000
  for (let i = 0; i < total; i++) {
    const fd = store.open(`/many/f${i}`, MAKE, 0o644)
    expect(fd).toBeGreaterThan(0)
    expect(store.close(fd)).toBe(0)
  }
  const folder = store.open("/many", OpenFlag.READ | OpenFlag.DIRECTORY, 0)
  const got: string[] = []
  expect(store.readdir(folder, 2, (name) => got.push(name) > 0)).toBe(0)
  expect(got).toEqual(Array.from({ length: total }, (_, i) => `f${i}`))
  expect(store.close(folder)).toBe(0)
  expect(keeper().commit()).toBe(0)
  expect(check(store)).toEqual([])
}, 120_000)
