import { heapStats } from "bun:jsc"
import { afterAll, expect, spyOn, test } from "bun:test"
import { check } from "../../kernel/audit/store.ts"
import { checkDisk } from "../../kernel/audit/disk.ts"
import {
  DiskHold,
  DiskState,
  FileState,
  Head,
  InodeField,
  LOAD_ROOM,
  LoadField,
  LoadState,
  PAGE,
  type Sizes,
} from "../../../kernel/tables/store.ts"
import { isInDoubt } from "../../../kernel/tables/disk.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { DISK_OWNER } from "../../../kernel/tables/layout.ts"
import { failForGood } from "../../kernel/core.ts"
import { Errno, newStat, OpenFlag, ROOT_INO, type Stat } from "../../../kernel/tables/files.ts"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import { HandleLost, SiteCleared } from "../../../store/disk/disk-file.ts"
import {
  doubtFile,
  fileState,
  letGo,
  letGoOnceSaved,
  takeBack,
} from "../../../store/disk/disk-hold.ts"
import { type DiskJob, type OpenFile, runDisk } from "../../../store/disk/disk-loop.ts"
import { readRoot } from "../../../store/disk/root.ts"
import { SiteSign } from "../../../store/disk/site-sign.ts"
import { SEGMENT } from "../../../store/disk/space.ts"
import { hasUnsaved, isAllKept, type StoreWords } from "../../../store/disk/unsaved.ts"
import { readVolume, readWithRetries, showVolume } from "../../../store/disk/volume.ts"
import { EndingFile } from "../ending-file.ts"
import { MemoryFile } from "../memory-file.ts"
import { mounted } from "../mounted.ts"
import { diskSide } from "../../kernel/disk-side.ts"
import { tablesFor } from "../../kernel/world.ts"
import { expectSyncWait, reopens } from "./reopens.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import type { Programs } from "../programs.ts"
import { expectRemoved, removeIfPresent } from "./checked.ts"

await chooseForFile(afterAll)

/** Only a limit for a test that hangs. A full machine needs a minute for what takes 19 s otherwise. */
const HANG_MS = 200_000
// The hang check must keep running when a test controls the disk's clock.
const realNow = performance.now.bind(performance)

const DISK = DISK_OWNER + 1
const SIZES: Sizes = { inodes: 256, dentries: 512, handles: 32, pages: 256 }
const NEW = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ

/**
 * As in WebKit: the page has to answer when the file gets larger than its handle has asked for so far, and this Worker sleeps
 * until then. While `isBusy`, it does not.
 */
class AskingFile extends EndingFile {
  isBusy = false
  /** The page gets busy as soon as something is written. */
  isBusySoon = false
  /** So many answers still come, and with the next question the page is busy. */
  answers = Infinity
  /** The disk clock starts after the Worker has begun. */
  now = performance.now()
  /** A flush takes so long. */
  flushMs = 0
  /** The page was busy when it had to answer. In a browser this Worker would sleep now. */
  stuck = 0
  /** The file grew after a write, and not right after an answer. */
  late = 0
  grown = 0
  /** Somebody waits for an answer, which does not come before the page has time. */
  onAsked: () => void = () => {}
  private capacity = 0
  private isAnswered = true
  override write(from: Uint8Array, options: { at: number }): number {
    this.isAnswered = false
    this.isBusy ||= this.isBusySoon
    return super.write(from, options)
  }
  override flush(): void {
    this.now += this.flushMs
    super.flush()
  }
  override truncate(size: number): void {
    if (size > this.memory.getSize()) this.ask(size)
    super.truncate(size)
  }
  private ask(size: number): void {
    this.grown++
    if (!this.isAnswered) this.late++
    if (size <= this.capacity) return
    if (this.isBusy) this.stuck++
    this.capacity = 2 ** Math.ceil(Math.log2(size + 1))
  }
  override async isCurrent(): Promise<boolean> {
    this.isBusy ||= this.answers-- === 0
    if (this.isBusy) this.onAsked()
    while (this.isBusy) await Bun.sleep(1)
    this.isAnswered = true
    return super.isCurrent()
  }
  override async reopen(): Promise<boolean> {
    this.isAnswered = true
    this.capacity = this.memory.getSize()
    return super.reopen()
  }
}

/** Counts how often the browser is asked about the file. */
class CountingFile extends EndingFile {
  asked = 0
  override isCurrent(): Promise<boolean> {
    this.asked++
    return super.isCurrent()
  }
}

/** Where a program waits for the disk Worker, which has the same thread here. */
type Program = (system: System) => Generator<void>
interface System {
  store: Programs
  disk: SharedDisk
  w: Int32Array
  locks: string[]
  /** How long the disk Worker wanted to sleep at most, each time. */
  naps: number[]
}
const FINISHED = "the program has finished"

/** Numbers below `end` that are the same in every run. */
function randomFrom(seed: number): (end: number) => number {
  let state = seed
  return (end) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0
    return (state >>> 8) % end
  }
}

// Only synchronous crash checks and visits reuse their tables. A live loop can leave a browser answer pending.
const visiting = reopens(SIZES)
const checking = reopens(SIZES)

/** With all names in memory, because a program here cannot wait in the middle of a call. */
async function opened(file: OpenFile, open = reopens(SIZES)) {
  const { disk, store } = await readWithRetries(file, open)
  expect(disk.loader.names(ROOT_INO)).toBe(0)
  store.loader = undefined
  store.onSync = () => 0
  return { disk, store }
}
interface RunOptions extends Partial<Pick<DiskJob, "onUnsaved" | "takeLock">> {
  readonly sizes?: Sizes
  readonly open?: ReturnType<typeof reopens>
  /** What a program does before the disk Worker's first turn. In its first pause it writes the last commit once more. */
  readonly before?: (store: Programs) => void
}
/** After the disk's end nobody waits longer than this many steps. */
const STEPS_MOST = 100_000
/** Run a program and the disk Worker's loop by turns, until one of them ends. Tells how. */
async function run(
  file: OpenFile,
  program: Program,
  checkpointAt = 1 << 30,
  { sizes = SIZES, open = reopens(sizes), before, ...more }: RunOptions = {},
): Promise<string> {
  const { disk, store } = await opened(file, open)
  disk.checkpointAt = checkpointAt
  const { w, at } = store
  const locks: string[] = []
  const naps: number[] = []
  before?.(store)
  const steps = program({ store, disk, w, locks, naps })
  const end = realNow() + HANG_MS
  const loop = runDisk({
    w,
    at,
    owner: DISK,
    disk,
    file,
    sleep: (_, limitMs) => {
      naps.push(limitMs)
      // The disk Worker's turns can follow each other without a pause in which a timer could end the test.
      if (realNow() > end) throw new Error("the program waits for something that never comes")
      if (steps.next().done) throw new Error(FINISHED)
    },
    takeLock: async () => void locks.push("taken"),
    giveLockBack: async () => void locks.push("given"),
    ...more,
  })
  const how = await loop.catch((error: Error) => error.message)
  if (how === FINISHED) return how
  // Whoever waited is told by now, whatever happened.
  try {
    for (let i = 0; i < STEPS_MOST; i++) if (steps.next().done) return how
  } catch (error) {
    throw new Error(`the program failed after the disk's end: ${how}`, { cause: error })
  }
  throw new Error(`the program still waits after the disk's end: ${how}`)
}
function* sync({ store }: System, expected = 0): Generator<void> {
  const ticket = store.askSync()
  while (Atomics.load(store.w, Head.SYNC_DONE) - ticket < 0) yield
  expect(store.waitSync(ticket)).toBe(expected)
}

function put(store: Programs, path: string, value: number, pages = 3): void {
  const h = store.open(path, NEW, 0o644)
  expect(h).toBeGreaterThan(0)
  expect(store.write(h, new Uint8Array(pages * PAGE).fill(value), 0)).toBe(pages * PAGE)
  store.close(h)
}
function valueOf(store: Programs, path: string, pages = 3): number {
  const h = store.open(path, OpenFlag.READ, 0)
  if (h < 0) return h
  const into = new Uint8Array(pages * PAGE)
  expect(store.read(h, into, 0)).toBe(into.length)
  store.close(h)
  return into.every((b) => b === into[0]) ? into[0]! : NaN
}
/** What a new page finds after a crash that loses everything that was not flushed. */
function afterCrash(memory: MemoryFile): Programs {
  const { store, disk } = checking(readVolume(memory.crashed(() => false)))
  expect(checkDisk(store, disk)).toEqual([])
  return store
}

/** The cut sweeps use immediate browser replies. Only these runs can reuse backing after the loop ends. */
const cutTables = reopens(SIZES)
const replay = (file: EndingFile, program: Program, checkpointAt?: number): Promise<string> =>
  run(file, program, checkpointAt, { open: cutTables })

const ROUNDS = 12
/** So many that a tree is written, both root records lead to it, and the old one is given up. */
const ROUNDS_OF_A_TREE = 20
const busy = (file: EndingFile, rounds = ROUNDS): Program =>
  function* (system) {
    const { store, disk } = system
    for (let i = 0; i < rounds; i++) {
      put(store, `/f${i % 5}`, i + 1)
      if (i % 4 === 3 && i > 3) expectRemoved(store, `/f${(i + 1) % 5}`)
      yield* sync(system)
      if (file.isNew) expect(valueOf(afterCrash(file.memory), `/f${i % 5}`)).toBe(i + 1)
    }
    for (let i = 0; i < 20; i++) yield
    expect(check(store)).toEqual([])
    expect(checkDisk(store, disk)).toEqual([])
  }

/** The first call after mounting. */
async function firstCall(memory = new MemoryFile()): Promise<number> {
  const mounted = new EndingFile(memory)
  await opened(mounted)
  return mounted.calls + 1
}

/** What is in memory once the volume in `file` is open. So many pages have to fit on the disk that the file has to grow. */
async function tablesOf(file: OpenFile): Promise<Buffer> {
  const at = kernelLayout({ rows: SIZES.inodes, pages: 2048, processes: 32, pipes: 16, blocks: 32 })
  const memory = tablesFor(at)
  const { make } = diskSide(memory, at)
  // Retry in the same tables. Only the store, not the kernel clock or the disk's scratch, must match.
  await readWithRetries(file, (volume) => showVolume(memory, at, volume, 100, make))
  return Buffer.from(memory, at.base * Int32Array.BYTES_PER_ELEMENT, at.bytes)
}

test("a file that ends at any call while its volume is being opened is opened again, and nothing of the first try is left", async () => {
  const before = new EndingFile(new MemoryFile())
  expect(await replay(before, busy(before, ROUNDS_OF_A_TREE), 1 << 13)).toBe(FINISHED)
  const used = (): MemoryFile => before.memory.crashed(() => true)
  const whole = new EndingFile(used())
  const tables = await tablesOf(whole)
  expect(whole.calls).toBeGreaterThan(10)
  for (let i = 2; i <= 2 * whole.calls + 1; i++) {
    const file = new EndingFile(used(), (call) => call === i >> 1)
    file.endsLate = i % 2 === 1
    expect([i, tables.equals(await tablesOf(file)), file.reopened]).toEqual([i, true, 1])
  }
})

test("a new volume opens although its file ends at any call meanwhile", async () => {
  const calls = await firstCall()
  expect(calls).toBeGreaterThan(10)
  for (let i = 2; i < 2 * calls; i++) {
    const file = new EndingFile(new MemoryFile(), (call) => call === i >> 1)
    file.endsLate = i % 2 === 1
    expect([i, await replay(file, busy(file)), file.reopened]).toEqual([i, FINISHED, 1])
  }
})

test("a volume whose file ends at every try, or is gone, does not open", async () => {
  const fails = new EndingFile(new MemoryFile(), (call) => call % 5 === 0)
  await expect(tablesOf(fails)).rejects.toBeInstanceOf(HandleLost)
  expect(fails.reopened).toBe(3)
  const cleared = new EndingFile(new MemoryFile(), (call) => call === 5)
  cleared.isCleared = true
  await expect(tablesOf(cleared)).rejects.toBeInstanceOf(SiteCleared)
})

test.each([false, true])(
  "a handle that ends at any call is opened again, and every answered sync is on disk. The next one has to write all again: %p",
  async (forgets) => {
    const whole = new EndingFile(new MemoryFile())
    expect(await replay(whole, busy(whole, ROUNDS_OF_A_TREE), 1 << 14)).toBe(FINISHED)
    expect(whole.calls).toBeGreaterThan(50)
    for (let i = 2 * (await firstCall()); i <= 2 * whole.calls + 1; i++) {
      const end = i >> 1
      const file = new EndingFile(new MemoryFile(), (call) => call === end)
      file.endsLate = i % 2 === 1
      file.forgets = forgets
      file.isRepeat = true
      expect(await replay(file, busy(file, ROUNDS_OF_A_TREE), 1 << 14)).toBe(FINISHED)
      expect(file.reopened).toBe(1)
    }
  },
  HANG_MS,
)

test(
  "a handle that ends twice, soon after another, is no matter either",
  async () => {
    const [rounds, checkpointAt] = [4, 1 << 12]
    // Somebody had it before, so that the first commit writes a mark.
    const before = new EndingFile(new MemoryFile())
    await replay(before, busy(before, rounds), checkpointAt)
    const used = (): MemoryFile => before.memory.crashed(() => true)
    const whole = new EndingFile(used())
    await replay(whole, busy(whole, rounds), checkpointAt)
    for (let end = await firstCall(used()); end <= whole.calls; end++) {
      for (let later = 3; later <= 14; later++) {
        const file = new EndingFile(used(), (call) => call === end || call === end + later)
        file.isRepeat = true
        file.endsLate = (end + later) % 2 === 0
        expect([end, later, await replay(file, busy(file, rounds), checkpointAt)]).toEqual([
          end,
          later,
          FINISHED,
        ])
      }
    }
  },
  HANG_MS,
)

test("a handle that ends again and again does not stop the volume", async () => {
  const first = await firstCall()
  for (const every of [23, 29, 31]) {
    const file = new EndingFile(new MemoryFile(), (call) => call >= first && call % every === 0)
    expect(await replay(file, busy(file), 1 << 14)).toBe(FINISHED)
    expect(file.reopened).toBeGreaterThan(1)
  }
})
test("nor one whose owner looks into each segment before its first save, and never comes to the last with one handle", async () => {
  const before = new EndingFile(new MemoryFile())
  await replay(before, busy(before), 1 << 14)
  const segments = 40
  const used = (): MemoryFile => {
    const file = before.memory.crashed(() => true)
    file.truncate(segments * SEGMENT)
    return file
  }
  const first = await firstCall(used())
  for (const every of [segments + 1, segments + 3, segments + 7]) {
    const file = new EndingFile(used(), (call) => call >= first && call % every === 0)
    expect(await replay(file, busy(file), 1 << 14)).toBe(FINISHED)
    expect(file.reopened).toBeGreaterThan(1)
  }
})

test("whatever a failed flush forgot is written again, or not used", async () => {
  const whole = new EndingFile(new MemoryFile())
  expect(await replay(whole, busy(whole), 1 << 13)).toBe(FINISHED)
  expect(whole.flushes).toBeGreaterThan(12)
  for (let fails = 1; fails <= whole.flushes; fails++) {
    const file = new EndingFile(new MemoryFile())
    file.failsAt = (flush) => flush === fails
    file.isRepeat = true
    expect(await replay(file, busy(file), 1 << 13)).toBe(FINISHED)
    expect(file.reopened).toBe(1)
  }
})

/** Another tab has the file while its owner does not, and may end at one of its calls. */
function visit(memory: MemoryFile, value: number, endsAt = Infinity): EndingFile {
  const file = new EndingFile(memory, (call) => call === endsAt)
  try {
    const { store, disk } = visiting(readVolume(file))
    disk.checkpointAt = 1
    if (value > 0) put(store, "/theirs", value, 9)
    disk.save()
    for (let i = 0; i < 9; i++) disk.step()
  } catch (error) {
    if (!(error instanceof HandleLost)) throw error
  }
  return file
}

test(
  "a tab that only looks changes nothing for the one that comes back, whenever its file ended",
  async () => {
    const whole = new EndingFile(new MemoryFile())
    await replay(whole, busy(whole, ROUNDS_OF_A_TREE), 1 << 13)
    let visits = 0
    for (let end = await firstCall(); end <= whole.calls; end++) {
      const file = new EndingFile(new MemoryFile(), (call) => call === end)
      file.isRepeat = true
      file.onReopen = () => {
        // While it says nothing yet, it is nobody's volume, and whoever comes makes it theirs.
        if (!readRoot(file.memory)) return
        visit(file.memory, 0)
        visits++
      }
      expect(await replay(file, busy(file, ROUNDS_OF_A_TREE), 1 << 13)).toBe(FINISHED)
    }
    expect(visits).toBeGreaterThan(50)
  },
  HANG_MS,
)

test("a tab that ends in its first commit is noticed, or has changed nothing", async () => {
  const whole = new EndingFile(new MemoryFile())
  await replay(whole, busy(whole), 1 << 13)
  const all = visit(whole.memory, 7).calls
  let unnoticed = 0
  for (let end = await firstCall(); end <= whole.calls; end += 3) {
    for (let theirs = 1; theirs <= all; theirs++) {
      const file = new EndingFile(new MemoryFile(), (call) => call === end)
      file.isRepeat = true
      let mark = ""
      const markOf = (): string => String(readRoot(file.memory)?.subarray(4, 11).with(4, 0))
      file.onReopen = () => {
        const before = markOf()
        visit(file.memory, 7, theirs)
        mark = markOf() === before ? "same" : "new"
      }
      const how = await replay(
        file,
        function* (system) {
          try {
            yield* busy(file)(system)
          } catch (error) {
            // Its syncs fail once somebody else has the volume.
            if (fileState(system.w) !== FileState.CHANGED) throw error
          }
        },
        1 << 13,
      )
      if (mark === "same") unnoticed++
      expect(how).toContain(mark === "same" ? FINISHED : "somebody else has written")
    }
  }
  expect(unnoticed).toBeGreaterThan(10)
}, 200_000)

test("a tab that only looked cannot come back once the other one came back too and saved something", () => {
  const memory = new MemoryFile()
  const open = () => mounted(memory, SIZES)
  const first = open()
  put(first.store, "/a", 1)
  expect(first.disk.commit()).toBe(0)
  const second = open()
  second.disk.save()
  expect(first.disk.isStillMine()).toBe(true)
  put(first.store, "/b", 2)
  expect(first.disk.commit()).toBe(0)
  expect(second.disk.isStillMine()).toBe(false)
  expect(valueOf(afterCrash(memory), "/b")).toBe(2)
})

test("a file that ends while it is taken back is open for programs afterwards", async () => {
  let ends = false
  const file: EndingFile = new EndingFile(new MemoryFile(), () => {
    const isNow = ends
    ends = false
    return isNow
  })
  const how = await run(file, function* (system) {
    const { store, w } = system
    put(store, "/a", 1)
    letGo(w)
    while (fileState(w) !== FileState.CLOSED) yield
    file.onReopen = () => {
      ends = file.reopened === 0
    }
    takeBack(w)
    put(store, "/a", 2)
    yield* sync(system)
    expect(file.reopened).toBe(2)
    expect(fileState(w)).toBe(FileState.OPEN)
  })
  expect(how).toBe(FINISHED)
})

test("a device that fails every flush ends the mount, also when it looks like a file that has ended", async () => {
  const file = new EndingFile(new MemoryFile())
  const how = await run(file, function* (system) {
    const { store, w } = system
    put(store, "/a", 1)
    yield* sync(system)
    file.failsAt = () => true
    put(store, "/a", 2)
    yield* sync(system, -Errno.IO)
    expect(fileState(w)).toBe(FileState.BROKEN)
  })
  expect(how).toContain("again and again")
  expect(file.reopened).toBeLessThan(5)
  expect(valueOf(afterCrash(file.memory), "/a")).toBe(1)
})

test("a full disk that is only a restart of the browser's storage is no error for anybody", async () => {
  const file = new EndingFile(new MemoryFile())
  const how = await run(file, function* (system) {
    put(system.store, "/a", 1)
    yield* sync(system)
    file.saysFull = true
    for (let i = 0; i < 100; i++) {
      put(system.store, `/f${i}`, i + 1, 20)
      yield* sync(system)
    }
    expect(file.reopened).toBe(1)
    expect(valueOf(afterCrash(file.memory), "/f99", 20)).toBe(100)
  })
  expect(how).toBe(FINISHED)
})

/** Others push the first pages of a file out of memory, and are what is written again when the file is opened. */
function* pushOut(system: System, row: number, others: string, pages = 1): Generator<void> {
  const { store, w } = system
  const places = store.at.inode + row * InodeField.WORDS + InodeField.DIRECT
  const isInMemory = (): boolean => w.subarray(places, places + pages).some((place) => place > 0)
  for (let i = 0; isInMemory() && i < 100; i++) {
    put(store, `/${others}${i}`, 2, 20)
    yield* sync(system)
  }
  expect(isInMemory()).toBe(false)
}
/** Where the program's Worker asks for pages. */
const LOAD = Head.LOADS + 1 * LoadField.WORDS
/** Ask for the first page, or for `count` from another one on, and expect an answer. */
function* ask(
  { w }: System,
  row: number,
  expected: number,
  [first, count] = [0, 1],
): Generator<void> {
  w.set([row, first, count], LOAD + LoadField.INODE)
  Atomics.store(w, LOAD + LoadField.STATE, LoadState.ASKED)
  while (w[LOAD + LoadField.STATE] === LoadState.ASKED) yield
  expect(w[LOAD + LoadField.ERRNO]).toBe(expected)
}
function* bad(system: System): Generator<void, Stat> {
  put(system.store, "/bad", 1)
  yield* sync(system)
  const stat = newStat()
  expect(system.store.stat("/bad", true, stat)).toBe(0)
  yield* pushOut(system, stat.row, "other")
  return stat
}

test("one place that cannot be read is an error for whoever reads it, and for nobody else", async () => {
  const file = new EndingFile(new MemoryFile())
  const how = await run(file, function* (system) {
    const { store, disk, w } = system
    const { ino, row } = yield* bad(system)
    file.unreadable = disk.index.blockOf(ino, 0) * PAGE
    yield* ask(system, row, -Errno.IO)
    put(store, "/good", 3)
    yield* sync(system)
    expect(fileState(w)).toBe(FileState.OPEN)
  })
  expect(how).toBe(FINISHED)
})

test("a place that cannot be read is no error for whoever wants a page before it and gets others with it", async () => {
  const [PAGES, WANTED, BAD] = [6, 1, 3]
  const file = new EndingFile(new MemoryFile())
  const how = await run(file, function* (system) {
    const { store, disk, w } = system
    put(store, "/long", 1, PAGES)
    yield* sync(system)
    const stat = newStat()
    expect(store.stat("/long", true, stat)).toBe(0)
    yield* pushOut(system, stat.row, "other", PAGES)
    file.unreadable = disk.index.blockOf(stat.ino, BAD) * PAGE
    yield* ask(system, stat.row, 0, [WANTED, PAGES - WANTED])
    const places = store.at.inode + stat.row * InodeField.WORDS + InodeField.DIRECT
    const isInMemory = (page: number): boolean => w[places + page]! > 0
    expect([WANTED, WANTED + 1, BAD].map(isInMemory)).toEqual([true, false, false])
    yield* ask(system, stat.row, 0, [WANTED + 1, PAGES - WANTED - 1])
    yield* ask(system, stat.row, -Errno.IO, [BAD, 1])
    expect(fileState(w)).toBe(FileState.OPEN)
  })
  expect(how).toBe(FINISHED)
})

test("a place that could be read after all is not given up when the file ends there once more", async () => {
  const file = new EndingFile(new MemoryFile())
  const how = await run(file, function* (system) {
    const { ino, row } = yield* bad(system)
    file.unreadable = system.disk.index.blockOf(ino, 0) * PAGE
    for (const time of [1, 2, 3]) {
      file.unreadableTimes = 1
      yield* ask(system, row, 0)
      expect(file.reopened).toBe(time)
      yield* pushOut(system, row, `more${time}-`)
    }
  })
  expect(how).toBe(FINISHED)
})

test("a file that ends again and again while it is saved is no error for whoever waits for a page of it", async () => {
  const file = new EndingFile(new MemoryFile())
  const how = await run(file, function* (system) {
    const { store, w } = system
    const { row } = yield* bad(system)
    const load = Head.LOADS + 1 * LoadField.WORDS
    let failures = 0
    file.failsAt = () => {
      if (failures === 0) w.set([row, 0, 1], load + LoadField.INODE)
      if (failures === 0) Atomics.store(w, load + LoadField.STATE, LoadState.ASKED)
      return failures++ < 3
    }
    put(store, "/late", 5)
    yield* sync(system)
    while (w[load + LoadField.STATE] === LoadState.ASKED) yield
    expect(w[load + LoadField.ERRNO]).toBe(0)
    expect(file.reopened).toBe(3)
  })
  expect(how).toBe(FINISHED)
})

/** Fill memory with pages that are not saved. No other page is left then, not even those kept for loads. */
function takeAllPages({ store, disk, w }: System): void {
  const h = store.open("/hog", NEW, 0o644)
  const page = new Uint8Array(PAGE).fill(4)
  let count = 0
  const fill = (): number => {
    const before = count
    while (store.write(h, page, count * PAGE) === PAGE) count++
    return count - before
  }
  const stat = newStat()
  do {
    expect(store.stat("/hog", true, stat)).toBe(0)
    // Lets every page go that is saved, because few are free.
    if (count > 0) expect(disk.load(stat.row, 0, 1)).toBe(0)
  } while (fill() > 0)
  w[Head.PAGE_FREE] = 0
  w[Head.PAGE_HIGH] = SIZES.pages
  w[Head.PAGES_LEFT] = 0
}

test("a file that ends in the commit that makes room for a page says nothing about that page", async () => {
  const file = new EndingFile(new MemoryFile())
  const how = await run(file, function* (system) {
    const { disk } = system
    const { ino, row } = yield* bad(system)
    takeAllPages(system)
    expect(disk.load(row, 0, 1)).toBe(-Errno.NOSPC)
    // The commit's first write, before the page can come in the middle of it.
    file.write = (from, options) => {
      file.write = EndingFile.prototype.write
      file.isLost = true
      return file.write(from, options)
    }
    // And then this place ends it once by itself.
    file.onReopen = () => {
      if (file.reopened === 0)
        [file.unreadable, file.unreadableTimes] = [disk.index.blockOf(ino, 0) * PAGE, 1]
    }
    yield* ask(system, row, 0)
    expect(file.reopened).toBe(2)
  })
  expect(how).toBe(FINISHED)
})

test("a browser reply after the disk loop ends cannot put the next volume in doubt", async () => {
  const file = new EndingFile(new MemoryFile())
  const reply = Promise.withResolvers<boolean>()
  let asked = false
  file.isCurrent = () => {
    asked = true
    return reply.promise
  }
  try {
    const how = await run(file, function* ({ w }) {
      doubtFile(w)
      while (!asked) yield
    })
    expect(how).toBe(FINISHED)
    const { store } = await opened(new EndingFile(new MemoryFile()))
    expect(isInDoubt(store.w)).toBe(false)
    reply.resolve(true)
    await reply.promise
    expect(isInDoubt(store.w)).toBe(false)
  } finally {
    reply.resolve(false)
  }
})

test("the last save before the file is given up does not wait for the browser, which may wait for the page", async () => {
  const file = new EndingFile(new MemoryFile())
  file.isCurrent = () => new Promise(() => {})
  const how = run(file, function* ({ store, w }) {
    put(store, "/a", 1)
    // Now it is time to ask about the file again.
    Bun.sleepSync(1001)
    const want = store.askSync()
    letGo(w)
    while (fileState(w) !== FileState.CLOSED) yield
    expect(w[Head.SYNC_DONE]).toBe(want)
    expect(valueOf(afterCrash(file.memory), "/a")).toBe(1)
  })
  expect(await Promise.race([how, Bun.sleep(2000).then(() => "it waits")])).toBe(FINISHED)
})

test("a save that already waits for the browser does so no longer when the file is given up", async () => {
  const file = new EndingFile(new MemoryFile())
  let leave = (): void => {}
  file.isCurrent = () => {
    setTimeout(leave, 20)
    return new Promise(() => {})
  }
  const how = run(file, function* ({ store, w }) {
    leave = () => letGo(w)
    put(store, "/a", 1)
    // Now it is time to ask about the file again.
    Bun.sleepSync(1001)
    const want = store.askSync()
    while (fileState(w) !== FileState.CLOSED) yield
    expect(w[Head.SYNC_DONE]).toBe(want)
    expect(valueOf(afterCrash(file.memory), "/a")).toBe(1)
  })
  expect(await Promise.race([how, Bun.sleep(2000).then(() => "it waits")])).toBe(FINISHED)
})

test("a page that is busy when it is left loses nothing, however large its file has to be", async () => {
  const file = new AskingFile(new MemoryFile())
  let asked = 0
  const how = await run(file, function* (system) {
    const { store, w } = system
    file.onAsked = () => {
      asked++
      setTimeout(() => letGo(w), 5)
    }
    for (let round = 1; round <= 110; round++) {
      const pages = 1 + ((round * 7) % 20)
      put(store, `/${round}`, round, 20)
      yield* sync(system)
      put(store, `/more ${round}`, round, pages)
      file.isBusy = true
      // Every other time the save has begun before the page is left.
      if (round % 2 === 0) store.askSync()
      else letGo(w)
      while (Atomics.load(w, Head.SYNC_WANT) !== Atomics.load(w, Head.SYNC_DONE)) yield
      letGo(w)
      while (fileState(w) !== FileState.CLOSED) yield
      expect(valueOf(afterCrash(file.memory), `/more ${round}`, pages)).toBe(round)
      file.isBusy = false
      takeBack(w)
      while (fileState(w) !== FileState.OPEN) yield
    }
  })
  expect(how).toBe(FINISHED)
  expect({ stuck: file.stuck, late: file.late }).toEqual({ stuck: 0, late: 0 })
  expect(asked).toBeGreaterThan(0)
  expect(file.grown).toBeGreaterThan(10)
})

/** Save small files until the volume's file is only just large enough for one more small save. */
function* untilTight(system: System, pages: number): Generator<void> {
  const { store, disk } = system
  store.loader = disk.loader
  for (let i = 0; disk.space.free > pages + 850; i++) {
    put(store, `/${i}`, 1, 20)
    yield* sync(system)
  }
}

test("a page that is left with much to save is not asked for room that only later writes would need", async () => {
  const file = new AskingFile(new MemoryFile())
  const sizes = { ...SIZES, pages: 1024 }
  const how = await run(
    file,
    function* (system) {
      const { store, disk, w } = system
      yield* untilTight(system, sizes.pages)
      const page = new Uint8Array(20 * PAGE)
      const h = store.open("/last", NEW, 0o644)
      for (let i = 0; i < 43; i++)
        expect(store.write(h, page.fill(i), i * page.length)).toBe(page.length)
      file.isBusy = true
      letGo(w)
      while (fileState(w) !== FileState.CLOSED) yield
      expect(disk.space.free).toBeLessThan(sizes.pages)
    },
    undefined,
    { sizes },
  )
  expect(how).toBe(FINISHED)
  expect(file.stuck).toBe(0)
})

test("a save right after the file was opened again finds it large enough", async () => {
  const file = new AskingFile(new MemoryFile())
  const sizes = { ...SIZES, pages: 1024 }
  const how = await run(
    file,
    function* (system) {
      const { store, disk, w } = system
      yield* untilTight(system, sizes.pages)
      const h = store.open("/last", NEW, 0o644)
      const page = new Uint8Array(20 * PAGE)
      for (let i = 0; i < 43; i++)
        expect(store.write(h, page.fill(i), i * page.length)).toBe(page.length)
      const want = store.askSync()
      file.onAsked = () => setTimeout(() => (file.isBusy = file.isBusySoon = false), 5)
      file.isLost = file.isBusySoon = true
      while (w[Head.SYNC_DONE] !== want) yield
      expect(disk.space.free).toBeGreaterThan(sizes.pages)
    },
    undefined,
    { sizes },
  )
  expect(how).toBe(FINISHED)
  expect([file.reopened, file.stuck]).toEqual([1, 0])
})

test("a page that is left with its last answer is not asked for more", async () => {
  const file = new AskingFile(new MemoryFile())
  const how = await run(file, function* (system) {
    const { store, w } = system
    file.isCurrent = async () => {
      letGo(w)
      file.isBusy = true
      return true
    }
    let last = 0
    while (fileState(w) !== FileState.CLOSED) {
      if (!file.isBusy) put(store, `/${++last}`, last, 20)
      if (!file.isBusy) store.askSync()
      yield
    }
    expect(valueOf(afterCrash(file.memory), `/${last}`, 20)).toBe(last)
  })
  expect(how).toBe(FINISHED)
  expect(file.stuck).toBe(0)
})

test("the file grows between two saves and not in one, also when what is free lies in pieces", async () => {
  const file = new AskingFile(new MemoryFile())
  const random = randomFrom(7)
  const how = await run(
    file,
    function* (system) {
      const { store, disk } = system
      store.loader = disk.loader
      for (let round = 0; round < 600; round++) {
        const h = store.open(`/${random(80)}`, NEW, 0o644)
        expect(h).toBeGreaterThan(0)
        const pages = new Uint8Array((1 + random(20)) * PAGE).fill(round)
        const offset = random(60) * PAGE
        expect(store.write(h, pages, offset)).toBe(pages.length)
        const back = new Uint8Array(pages.length)
        expect(store.read(h, back, offset)).toBe(pages.length)
        expect(back).toEqual(pages)
        expect(store.close(h)).toBe(0)
        if (random(4) === 0) removeIfPresent(store, `/${random(80)}`)
        yield* sync(system)
      }
    },
    1 << 18,
  )
  expect(how).toBe(FINISHED)
  expect(file.late).toBe(0)
  expect(file.grown).toBeGreaterThan(10)
})

/**
 * Change small files until the volume's file has to grow before the next save. The browser has just answered, or did so
 * `answeredMs` ago. The next question stays open until the program lets the page answer.
 */
function* untilBusy(system: System, file: AskingFile, answeredMs = 0): Generator<void> {
  const { store, disk, w } = system
  store.loader = disk.loader
  yield* sync(system)
  for (let i = 0; !disk.isTight; i++) {
    yield* sync(system)
    put(store, `/${i}`, 1, 20)
  }
  file.answers = answeredMs > 0 ? 0 : 1
  if (answeredMs > 0) file.now += answeredMs
  else doubtFile(w)
  while (!file.isBusy) yield
}

test("while the page has no time to let the file grow, programs go on with the room that is there", async () => {
  const file = new AskingFile(new MemoryFile())
  const wasBusy: boolean[] = []
  const how = await runWithClock(file, function* (system) {
    const { store } = system
    const { row } = yield* bad(system)
    yield* untilBusy(system, file)
    const size = file.memory.getSize()
    yield* ask(system, row, 0)
    for (let i = 1; i <= 8; i++) {
      put(store, "/while busy", i, 4)
      yield* sync(system)
      wasBusy.push(file.isBusy)
      expect(valueOf(afterCrash(file.memory), "/while busy", 4)).toBe(i)
    }
    file.isBusy = false
    // Not until `isTight` says no: with nothing left to write, that can be so before the answer has come.
    while (file.memory.getSize() === size) yield
    expect(file.memory.getSize()).toBeGreaterThan(size)
  })
  expect(how).toBe(FINISHED)
  expect(wasBusy).toEqual(Array.from({ length: 8 }, () => true))
  expect({ stuck: file.stuck, late: file.late }).toEqual({ stuck: 0, late: 0 })
})

/** Change something and ask for a sync. False if it has not been answered after a while, in which the page is busy. */
function* isAnswered({ store, w }: System, change: () => void): Generator<void, boolean> {
  change()
  const want = store.askSync()
  for (let i = 0; i < 100 && Atomics.load(w, Head.SYNC_DONE) !== want; i++) yield
  if (Atomics.load(w, Head.SYNC_DONE) !== want) return false
  expect(store.waitSync(want)).toBe(0)
  return true
}
const LARGE = 20

// Let the disk Worker reach the end of each turn while it waits for the browser.
const LOOK_MS = 0.01
/** Only the test can age the last answer by a second or let the busy page answer again. */
async function runWithClock(
  file: AskingFile,
  program: Program,
  options?: RunOptions,
): Promise<string> {
  const clock = spyOn(performance, "now").mockImplementation(() => (file.now += LOOK_MS))
  try {
    return await run(file, program, undefined, options)
  } finally {
    file.isBusy = false
    clock.mockRestore()
  }
}

test("while the page has no time, only what surely fits into the file is saved, and nobody hears of a full disk", async () => {
  const file = new AskingFile(new MemoryFile())
  const how = await runWithClock(file, function* (system) {
    const { store, w } = system
    yield* untilBusy(system, file)
    const size = file.memory.getSize()
    let saved = 0
    while (yield* isAnswered(system, () => put(store, `/more ${saved}`, saved + 1, LARGE))) {
      expect(valueOf(afterCrash(file.memory), `/more ${saved}`, LARGE)).toBe(saved + 1)
      saved++
    }
    expect(saved).toBeGreaterThan(0)
    // Whoever asks for room could make the file grow too.
    const load = Head.LOADS + LoadField.WORDS
    w.set([0, LOAD_ROOM, 0], load + LoadField.INODE)
    Atomics.store(w, load + LoadField.STATE, LoadState.ASKED)
    for (let i = 0; i < 100; i++) yield
    expect(w[load + LoadField.STATE]).toBe(LoadState.ASKED)
    expect({ isBusy: file.isBusy, full: w[Head.FULL], size: file.memory.getSize() }).toEqual({
      isBusy: true,
      full: 0,
      size,
    })
    file.isBusy = false
    while (w[load + LoadField.STATE] === LoadState.ASKED) yield
    yield* sync(system)
    expect(valueOf(afterCrash(file.memory), `/more ${saved}`, LARGE)).toBe(saved + 1)
  })
  expect(how).toBe(FINISHED)
  expect({ stuck: file.stuck, late: file.late }).toEqual({ stuck: 0, late: 0 })
})

test("while the page has no time, whoever may add nothing more waits for it, and hears of no full disk", async () => {
  const file = new AskingFile(new MemoryFile())
  const program = function* (system: System): Generator<void> {
    const { store, w } = system
    yield* untilBusy(system, file)
    for (let i = 0; w[Head.FULL] === 0; i++) {
      expect(yield* isAnswered(system, () => put(store, `/more ${i}`, 1, LARGE))).toBe(true)
      expect(valueOf(afterCrash(file.memory), `/more ${i}`, LARGE)).toBe(1)
    }
    // A program that finds this asks with a sync, and takes the disk for full when it finds the same after a few answers.
    const ticket = store.askSync()
    for (let i = 0; i < 100; i++) yield
    expect(w[Head.SYNC_DONE]).toBeLessThan(ticket)
    expect(file.isBusy).toBe(true)
    file.isBusy = false
    while (w[Head.SYNC_DONE] !== ticket) yield
    expect(store.waitSync(ticket)).toBe(0)
    expect(w[Head.FULL]).toBe(0)
    put(store, "/after", 2, LARGE)
    yield* sync(system)
    expect(valueOf(afterCrash(file.memory), "/after", LARGE)).toBe(2)
  }
  // So many pages that programs are stopped before a save has no room.
  const sizes = { ...SIZES, pages: 1024 }
  const how = await runWithClock(file, program, { sizes })
  expect(how).toBe(FINISHED)
  expect(file.stuck).toBe(0)
})

test("a save that fails while the page has no time is made again before anybody hears of it", async () => {
  const file = new AskingFile(new MemoryFile())
  const how = await runWithClock(file, function* (system) {
    const { store } = system
    yield* untilBusy(system, file)
    file.memory.isDiskFull = true
    let writes = 0
    const write = file.write.bind(file)
    file.write = (from, options) => {
      writes++
      return write(from, options)
    }
    expect(yield* isAnswered(system, () => put(store, "/a", 1))).toBe(false)
    // One try, which is for the root record and the contents.
    expect(writes).toBeLessThan(4)
    file.memory.isDiskFull = false
    file.isBusy = false
    yield* sync(system)
    expect(valueOf(afterCrash(file.memory), "/a")).toBe(1)
  })
  expect(how).toBe(FINISHED)
})

test("when a flush fails while the page has no time, the disk Worker rests until then", async () => {
  const file = new AskingFile(new MemoryFile())
  const how = await runWithClock(file, function* (system) {
    const { store, disk, w } = system
    yield* untilBusy(system, file)
    const saves = spyOn(disk, "save")
    file.flush = () => {
      throw new DOMException("the disk is broken", "InvalidStateError")
    }
    put(store, "/a", 1)
    const ticket = store.askSync()
    while (w[Head.FAILED] === 0) yield
    for (let i = 0; i < 20; i++) yield
    expect(file.isBusy).toBe(true)
    // The sync is still waiting, and no other save could help it.
    expect(saves).toHaveBeenCalledTimes(1)
    file.isBusy = false
    while (Atomics.load(w, Head.SYNC_DONE) - ticket < 0) yield
    expect(store.waitSync(ticket)).toBe(-Errno.IO)
  })
  expect(how).toBe(FINISHED)
})

test("without an answer about the file for a second, no sync is said to be done", async () => {
  const file = new AskingFile(new MemoryFile())
  const how = await runWithClock(file, function* (system) {
    const { store, w } = system
    yield* untilBusy(system, file)
    put(store, "/a", 1)
    yield* sync(system)
    expect(file.isBusy).toBe(true)
    file.now += 1001
    put(store, "/a", 2)
    const want = store.askSync()
    for (let i = 0; i < 20; i++) yield
    expect(w[Head.SYNC_DONE]).not.toBe(want)
    file.isBusy = false
    while (w[Head.SYNC_DONE] !== want) yield
    expect(valueOf(afterCrash(file.memory), "/a")).toBe(2)
  })
  expect(how).toBe(FINISHED)
  expect(file.stuck).toBe(0)
})

test("a sync waits when the last question about the file that was answered is a second old, however new the open one is", async () => {
  const file = new AskingFile(new MemoryFile())
  const how = await runWithClock(file, function* (system) {
    const { store } = system
    yield* untilBusy(system, file, 1001)
    expect(yield* isAnswered(system, () => put(store, "/a", 1))).toBe(false)
    expect(file.isBusy).toBe(true)
    file.isBusy = false
    yield* sync(system)
    expect(valueOf(afterCrash(file.memory), "/a")).toBe(1)
  })
  expect(how).toBe(FINISHED)
})

/** When the page stops answering questions about the file. */
const SLOW_SAVES: Record<string, (system: System, file: AskingFile) => Generator<void>> = {
  "after an answer that is new when it begins": function* (system, file) {
    yield* sync(system)
    file.answers = 0
  },
  "after an answer that comes while it goes on": function* (system, file) {
    yield* sync(system)
    file.now += 1001
    file.answers = 1
  },
  "while the page has no time to let the file grow": untilBusy,
}
for (const [when, begin] of Object.entries(SLOW_SAVES))
  test(`nobody hears of a save that takes longer than a second, ${when}, before the browser has answered again`, async () => {
    const file = new AskingFile(new MemoryFile())
    const how = await runWithClock(file, function* (system) {
      yield* begin(system, file)
      file.flushMs = 1001
      expect(yield* isAnswered(system, () => put(system.store, "/a", 1))).toBe(false)
      expect(valueOf(afterCrash(file.memory), "/a")).toBe(1)
      expect(file.isBusy).toBe(true)
      file.flushMs = 0
      file.isBusy = false
      yield* sync(system)
    })
    expect(how).toBe(FINISHED)
  })

const REASONS_TO_ASK: Record<string, (system: System, file: AskingFile) => number> = {
  "a save a second after the last answer": ({ store }, file) => {
    file.now += 1001
    put(store, "/a", 1)
    store.askSync()
    return 0
  },
  "a save that the disk refuses": ({ store }, file) => {
    file.memory.isDiskFull = true
    put(store, "/a", 1)
    store.askSync()
    return -Errno.NOSPC
  },
  "a doubt about the file": ({ w }) => {
    doubtFile(w)
    return 0
  },
}
for (const [reason, begin] of Object.entries(REASONS_TO_ASK))
  test(`programs go on reading, and no sync is done, while the page has no time to answer after ${reason}`, async () => {
    const file = new AskingFile(new MemoryFile())
    const how = await runWithClock(file, function* (system) {
      const { row } = yield* bad(system)
      expect(system.disk.isTight).toBe(false)
      file.answers = 0
      const errno = begin(system, file)
      while (!file.isBusy) yield
      yield* ask(system, row, 0)
      expect(yield* isAnswered(system, () => {})).toBe(false)
      expect(file.isBusy).toBe(true)
      file.isBusy = false
      yield* sync(system, errno)
    })
    expect(how).toBe(FINISHED)
  })

test("a file that ends while the page has no time is opened again, and nothing is lost", async () => {
  let ends = false
  const file = new AskingFile(new MemoryFile(), () => ends)
  file.onReopen = () => void (ends = false)
  const how = await runWithClock(file, function* (system) {
    const { row } = yield* bad(system)
    yield* untilBusy(system, file)
    ends = true
    // From here on nobody but this Worker's timers can go on.
    setTimeout(() => (file.isBusy = false), 20)
    yield* ask(system, row, 0)
    put(system.store, "/a", 1)
    yield* sync(system)
    expect(valueOf(afterCrash(file.memory), "/a")).toBe(1)
  })
  expect(how).toBe(FINISHED)
  expect(file.reopened).toBe(1)
})

test("a file that was given up while the page had no time comes back, and nothing is lost", async () => {
  const file = new AskingFile(new MemoryFile())
  const how = await runWithClock(file, function* (system) {
    const { store, w } = system
    // Without a sign of a clear. After one the disk Worker sleeps in reach of the browser, and nothing here goes on meanwhile.
    yield* untilBusy(system, file, 1)
    letGo(w)
    while (fileState(w) !== FileState.CLOSED) yield
    setTimeout(() => (file.isBusy = false), 20)
    takeBack(w)
    while (fileState(w) !== FileState.OPEN) yield
    put(store, "/a", 1)
    yield* sync(system)
    expect(valueOf(afterCrash(file.memory), "/a")).toBe(1)
  })
  expect(how).toBe(FINISHED)
  expect(file.reopened).toBe(1)
})

/** A volume whose file lost its end in a crash, and with it only zeros. `gone` large files are deleted. */
function endLost(gone: number): MemoryFile {
  const file = new MemoryFile()
  const { store, disk } = mounted(file, { ...SIZES, pages: 1024 })
  for (let i = 0; i < 14; i++) {
    put(store, `/${i}`, 1, 240)
    disk.save()
  }
  for (let i = 0; i < gone; i++) expectRemoved(store, `/${i}`)
  for (let i = 0; i < 12; i++) {
    put(store, "/last", i, 1)
    disk.save()
  }
  const { space } = disk
  let end = file.getSize() / PAGE
  while (!space.isUsed(end - 1) && !disk.ownSegments().has(Math.floor((end - 1) / 256))) end--
  const left = file.crashed(() => false)
  left.truncate(end * PAGE)
  left.flush()
  return left
}
const MANY_PAGES: Sizes = { ...SIZES, pages: 8192 }
/**
 * How many pages have to change right after opening until the file has to grow before they are saved. They fit into it as it is,
 * but not what may come later. That depends on where the store puts its blocks.
 */
function tightAfter(memory: MemoryFile): number {
  // The program writes once after opening. Overwriting a previous probe can leave extra dirty pages.
  for (let pages = 128; pages < MANY_PAGES.pages >> 2; pages += 256) {
    const { store, disk } = mounted(new MemoryFile(memory), MANY_PAGES)
    put(store, "/new", 2, pages)
    if (disk.isTight && disk.space.isEnough(0, pages)) return pages
  }
  throw new Error("this volume has too much room")
}

test("the first save after opening waits until the page has time, because it can make the file longer", async () => {
  const memory = endLost(8)
  const pages = tightAfter(memory)
  const file = new AskingFile(memory)
  let size = 0
  const program: Program = function* (system) {
    const { disk, w } = system
    while (!file.isBusy) yield
    expect(disk.isTight).toBe(true)
    expect(disk.space.isEnough(0, pages)).toBe(true)
    for (let i = 0; i < 100; i++) yield
    expect(Atomics.load(w, Head.SYNC_DONE)).not.toBe(Atomics.load(w, Head.SYNC_WANT))
    expect({ isBusy: file.isBusy, size: file.memory.getSize() }).toEqual({ isBusy: true, size })
    file.isBusy = false
    yield* sync(system)
    expect(file.memory.getSize()).toBeGreaterThan(size)
  }
  const before = (store: Programs): void => {
    // Opening it made it longer already.
    size = file.memory.getSize()
    file.answers = 0
    put(store, "/new", 2, pages)
    store.askSync()
  }
  const how = await runWithClock(file, program, { sizes: MANY_PAGES, before })
  expect(how).toBe(FINISHED)
  expect({ stuck: file.stuck, late: file.late }).toEqual({ stuck: 0, late: 0 })
})

test("room for deletions is set aside a second after the last sync, and the file grows for it only after an answer", async () => {
  const file = new AskingFile(new MemoryFile())
  let waited = 0
  const how = await run(file, function* (system) {
    const { store, disk } = system
    put(store, "/a", 1)
    yield* sync(system)
    const from = performance.now()
    const works = [spyOn(disk, "setAside"), spyOn(disk, "growForAside")]
    // Whoever syncs again and again never meets it.
    for (let next = from; next < from + 1500; next += 50) {
      while (performance.now() < next) yield
      put(store, "/a", 2)
      yield* sync(system)
    }
    for (const work of works) expect(work).not.toHaveBeenCalled()
    const last = performance.now()
    file.isBusy = true
    let isAsked = false
    file.onAsked = () => (isAsked = true)
    while (!isAsked) yield
    waited = performance.now() - last
    const size = file.memory.getSize()
    for (let i = 0; i < 100; i++) yield
    expect(file.memory.getSize()).toBe(size)
    file.isBusy = false
    while (disk.lacksAside) yield
    expect(file.memory.getSize()).toBeGreaterThan(size)
    put(store, "/a", 7)
    yield* sync(system)
    expect(valueOf(afterCrash(file.memory), "/a")).toBe(7)
  })
  expect(how).toBe(FINISHED)
  expect(waited).toBeGreaterThan(900)
  expect({ stuck: file.stuck, late: file.late }).toEqual({ stuck: 0, late: 0 })
})

test("a full disk does not keep the file open when the browser cannot answer, and nobody is told that it is full", async () => {
  const file = new EndingFile(new MemoryFile())
  const how = run(file, function* (system) {
    const { store, w } = system
    put(store, "/a", 1)
    yield* sync(system)
    file.isCurrent = () => new Promise(() => {})
    file.memory.isDiskFull = true
    put(store, "/a", 2)
    const want = store.askSync()
    letGo(w)
    while (fileState(w) !== FileState.CLOSED) yield
    // Whoever ends the page can see why nothing more was saved.
    expect(w[Head.FULL]).toBe(Errno.NOSPC)
    expect(w[Head.SYNC_ERRNO]).toBe(0)
    expect(w[Head.SYNC_DONE]! - want).toBeLessThan(0)
  })
  expect(await Promise.race([how, Bun.sleep(2000).then(() => "it waits")])).toBe(FINISHED)
})

test("what a full disk did not take before the file was given up is saved as soon as it is back", async () => {
  const file = new EndingFile(new MemoryFile())
  const how = await run(file, function* (system) {
    const { store, w } = system
    put(store, "/a", 1)
    yield* sync(system)
    file.memory.isDiskFull = true
    put(store, "/a", 2)
    yield* sync(system, -Errno.NOSPC)
    letGo(w)
    while (fileState(w) !== FileState.CLOSED) yield
    expect(w[Head.SYNC_ERRNO]).toBe(Errno.NOSPC)
    expect(valueOf(afterCrash(file.memory), "/a")).toBe(1)
    file.memory.isDiskFull = false
    takeBack(w)
    while (fileState(w) !== FileState.OPEN) yield
    expect(w[Head.SYNC_ERRNO]).toBe(0)
    expect(valueOf(afterCrash(file.memory), "/a")).toBe(2)
  })
  expect(how).toBe(FINISHED)
})

test("the first change after the file was given up is told, and no other one", async () => {
  const file = new EndingFile(new MemoryFile())
  const told: (number | undefined)[] = []
  const program: Program = function* ({ store, w, naps }) {
    put(store, "/before", 1)
    // The Worker now gathers changes, and a further one does not wake it.
    yield
    const gathering = w[Head.DISK_WAKE]!
    put(store, "/before", 2)
    expect(w[Head.DISK_WAKE]).toBe(gathering)
    letGo(w)
    while (fileState(w) !== FileState.CLOSED) yield
    yield
    expect(told).toEqual([])
    const asleep = w[Head.DISK_WAKE]!
    put(store, "/first", 2)
    expect(w[Head.DISK_WAKE]).not.toBe(asleep)
    yield
    expect(told).toEqual([0])
    // It sleeps on. Whatever changes now does not wake it.
    const before = naps.length
    const wakes = w[Head.DISK_WAKE]
    put(store, "/second", 3)
    expect(w[Head.DISK_WAKE]).toBe(wakes!)
    expect(naps).toHaveLength(before)
    takeBack(w)
    while (fileState(w) !== FileState.OPEN) yield
    yield
    expect(told).toEqual([0, undefined])
    yield* sync({ store } as System)
    expect(valueOf(afterCrash(file.memory), "/second")).toBe(3)
  }
  const onUnsaved = (refusal: number | undefined): void => void told.push(refusal)
  expect(await run(file, program, undefined, { onUnsaved })).toBe(FINISHED)
})

test("a file without a name changes after the file was given up, and the first change of another one is still told", async () => {
  const file = new EndingFile(new MemoryFile())
  /** Whether something would be lost, each time when the page is told and looks. */
  const lost: boolean[] = []
  let words: StoreWords | undefined
  const program: Program = function* (system) {
    const { store, w } = system
    words = store
    const nameless = store.open("/gone", NEW, 0o644)
    expectRemoved(store, "/gone")
    yield* sync(system)
    letGo(w)
    while (fileState(w) !== FileState.CLOSED) yield
    yield
    expect(store.write(nameless, new Uint8Array(PAGE), 0)).toBe(PAGE)
    yield
    // It goes with its programs, whatever the disk has.
    expect(lost).not.toContain(true)
    put(store, "/named", 2)
    yield
    expect(lost).toContain(true)
    takeBack(w)
    yield* sync(system)
    expect(valueOf(afterCrash(file.memory), "/named")).toBe(2)
  }
  const onUnsaved = (refusal: number | undefined): void => {
    if (refusal !== undefined) lost.push(hasUnsaved(words!))
  }
  expect(await run(file, program, undefined, { onUnsaved })).toBe(FINISHED)
})

test("a save that the disk refuses is told before the browser has answered, and also when it works again", async () => {
  const file = new EndingFile(new MemoryFile())
  const told: (number | undefined)[] = []
  const heard = Promise.withResolvers<void>()
  file.isCurrent = async () => {
    // The browser is asked only after that.
    expect(told).toEqual([Errno.NOSPC])
    await heard.promise
    return true
  }
  const how = run(
    file,
    function* (system) {
      const { store } = system
      put(store, "/a", 1)
      yield* sync(system)
      file.memory.isDiskFull = true
      put(store, "/a", 2)
      yield* sync(system, -Errno.NOSPC)
      file.memory.isDiskFull = false
      while (told.length < 2) yield
      expect(told).toEqual([Errno.NOSPC, undefined])
    },
    undefined,
    {
      onUnsaved: (refusal) => {
        told.push(refusal)
        heard.resolve()
      },
    },
  )
  expect(await how).toBe(FINISHED)
})

test("a store that has failed for good is told, and its Worker goes on", async () => {
  const told: (number | undefined)[] = []
  const program: Program = function* ({ store, w }) {
    put(store, "/a", 1)
    failForGood(w)
    for (let i = 0; i < 10; i++) yield
    expect(told).toEqual([Errno.IO])
    expect(valueOf(store, "/a")).toBe(1)
    letGo(w)
    while (fileState(w) !== FileState.CLOSED) yield
  }
  const file = new EndingFile(new MemoryFile())
  const onUnsaved = (refusal: number | undefined): void => void told.push(refusal)
  expect(await run(file, program, undefined, { onUnsaved })).toBe(FINISHED)
})

test("a store that fails for good after the disk has refused a save is told once more", async () => {
  const file = new EndingFile(new MemoryFile())
  const told: (number | undefined)[] = []
  const program: Program = function* (system) {
    const { store, w } = system
    // It may work again.
    file.isBroken = true
    put(store, "/a", 1)
    yield* sync(system, -Errno.IO)
    expect(told).toEqual([Errno.IO])
    failForGood(w)
    for (let i = 0; i < 3; i++) yield
    expect(told).toEqual([Errno.IO, Errno.IO])
  }
  const onUnsaved = (refusal: number | undefined): void => void told.push(refusal)
  expect(await run(file, program, undefined, { onUnsaved })).toBe(FINISHED)
})

test("the first change while another tab still has the lock is told", async () => {
  const file = new EndingFile(new MemoryFile())
  const told: (number | undefined)[] = []
  const lock = Promise.withResolvers<void>()
  const waits = Promise.withResolvers<System>()
  const how = run(
    file,
    function* (system) {
      const { store, w } = system
      put(store, "/before", 1)
      letGo(w)
      while (fileState(w) !== FileState.CLOSED) yield
      waits.resolve(system)
      takeBack(w)
      yield* sync(system)
      expect(told).toEqual([0, undefined])
      expect(valueOf(afterCrash(file.memory), "/while")).toBe(2)
    },
    undefined,
    { onUnsaved: (refusal) => void told.push(refusal), takeLock: () => lock.promise },
  )
  const { store, w } = await waits.promise
  await Bun.sleep(20)
  expect(told).toEqual([])
  const asleep = w[Head.DISK_WAKE]!
  put(store, "/while", 2)
  expect(w[Head.DISK_WAKE]).not.toBe(asleep)
  for (let i = 0; told.length === 0 && i < 100; i++) await Bun.sleep(10)
  expect(told).toEqual([0])
  // Nobody has to hear of another one.
  const wakes = w[Head.DISK_WAKE]
  put(store, "/later", 3)
  expect(w[Head.DISK_WAKE]).toBe(wakes!)
  lock.resolve()
  expect(await how).toBe(FINISHED)
})
/** So that the disk Worker, which has the same thread here, gets its turn. */
const nextTask = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
/** A tab that waits in line for its volume, with an open file that has no name. `free` lets it have the volume. */
async function inLine() {
  const file = new EndingFile(new MemoryFile())
  const told: (number | undefined)[] = []
  const lock = Promise.withResolvers<void>()
  const waits = Promise.withResolvers<{ store: Programs; nameless: number }>()
  const how = run(
    file,
    function* (system) {
      const { store, w } = system
      const nameless = store.open("/gone", NEW, 0o644)
      expectRemoved(store, "/gone")
      letGo(w)
      while (fileState(w) !== FileState.CLOSED) yield
      waits.resolve({ store, nameless })
      takeBack(w)
      yield* sync(system)
    },
    undefined,
    { onUnsaved: (refusal) => void told.push(refusal), takeLock: () => lock.promise },
  )
  const { store, nameless } = await waits.promise
  const { w } = store
  while (fileState(w) !== FileState.RETURNING || w[Head.DISK_IDLE] !== DiskState.IDLE)
    await nextTask()
  const free = async (): Promise<string> => {
    lock.resolve()
    return await how
  }
  return { store, w, nameless, told, free }
}
const MANY = 10_000

test("a program that writes to a deleted file all the time wakes a tab in line once, and the first change of another one is still told", async () => {
  const { store, w, nameless, told, free } = await inLine()
  const asleep = w[Head.DISK_WAKE]!
  for (let i = 0; i < MANY; i++) {
    expect(store.write(nameless, new Uint8Array([i]), 0)).toBe(1)
    await nextTask()
  }
  expect(w[Head.DISK_WAKE]! - asleep).toBe(1)
  expect(told).toEqual([])
  put(store, "/named", 2)
  for (let i = 0; told.length === 0 && i < 100; i++) await Bun.sleep(10)
  expect(told).toEqual([0])
  expect(w[Head.DISK_WAKE]! - asleep).toBe(1)
  expect(await free()).toBe(FINISHED)
})

test("a tab in line keeps nothing of each look, however long another tab has the volume", async () => {
  const { store, w, free } = await inLine()
  const objectsAfterLooks = async (): Promise<number> => {
    for (let i = 0; i < MANY; i++) {
      store.askSync()
      // It says so in each turn, once it has looked.
      while (w[Head.DISK_IDLE] !== DiskState.IDLE) await nextTask()
    }
    // The timers of the last looks end.
    await Bun.sleep(200)
    Bun.gc(true)
    return heapStats().objectCount
  }
  let before = await objectsAfterLooks()
  let most = 0
  // Something of the tests before this one can go in one of these rounds, and hide what stays in it.
  for (let round = 0; round < 4; round++) {
    const now = await objectsAfterLooks()
    most = Math.max(most, now - before)
    before = now
  }
  // One object for each look would be `MANY`.
  expect(most).toBeLessThan(MANY / 10)
  expect(await free()).toBe(FINISHED)
})

test("the first change is told also when the tab was hidden once more before it had the lock", async () => {
  const file = new EndingFile(new MemoryFile())
  const told: (number | undefined)[] = []
  let isFree = false
  const program: Program = function* (system) {
    const { store, w } = system
    letGo(w)
    while (fileState(w) !== FileState.CLOSED) yield
    setTimeout(() => letGo(w))
    takeBack(w)
    yield
    expect([fileState(w), told]).toEqual([FileState.CLOSED, []])
    put(store, "/while", 2)
    yield
    put(store, "/later", 3)
    yield
    expect(told).toEqual([0])
    isFree = true
    takeBack(w)
    yield* sync(system)
    expect(told).toEqual([0, undefined])
    expect(valueOf(afterCrash(file.memory), "/while")).toBe(2)
  }
  const takeLock = (signal: AbortSignal): Promise<void> => {
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    signal.addEventListener("abort", () => reject(signal.reason))
    if (isFree) resolve()
    return promise
  }
  const onUnsaved = (refusal: number | undefined): void => void told.push(refusal)
  expect(await run(file, program, undefined, { onUnsaved, takeLock })).toBe(FINISHED)
})

test("a volume that was let go is taken back, with what programs did meanwhile", async () => {
  const file = new EndingFile(new MemoryFile())
  const how = await run(file, function* (system) {
    const { store, w, locks } = system
    const whileClosing: FileState[] = []
    const savedByThen: unknown[] = []
    file.close = () => {
      whileClosing.push(fileState(w))
      // The page may end this Worker from here on.
      savedByThen.push(valueOf(afterCrash(file.memory), "/before"))
      EndingFile.prototype.close.call(file)
    }
    put(store, "/before", 1)
    letGo(w)
    while (fileState(w) !== FileState.CLOSED) yield
    // A page that is left has to know that all is saved before the browser has closed the file.
    expect(whileClosing).toEqual([FileState.CLOSING])
    expect(locks).toEqual(["given"])
    expect(file.isLost).toBe(true)
    expect(savedByThen).toEqual([1])
    put(store, "/meanwhile", 2)
    const ticket = store.askSync()
    const before = newStat()
    expect(store.stat("/before", true, before)).toBe(0)
    const load = Head.LOADS + 1 * LoadField.WORDS
    w.set([before.row, 0, 1], load + LoadField.INODE)
    Atomics.store(w, load + LoadField.STATE, LoadState.ASKED)
    for (let i = 0; i < 5; i++) yield
    expect(w[Head.SYNC_DONE]! - ticket).toBeLessThan(0)
    expect(w[load + LoadField.STATE]).toBe(LoadState.ASKED)
    // These words come right after the requests, and are none.
    expect(Atomics.load(w, Head.DISK_HOLD)).toBe(DiskHold.HEARD)
    takeBack(w)
    while (w[Head.SYNC_DONE]! - ticket < 0) yield
    expect(w[load + LoadField.STATE]).toBe(LoadState.DONE)
    expect(w[load + LoadField.ERRNO]).toBe(0)
    expect(fileState(w)).toBe(FileState.OPEN)
    expect(locks).toEqual(["given", "taken"])
    expect(valueOf(afterCrash(file.memory), "/meanwhile")).toBe(2)
  })
  expect(how).toBe(FINISHED)
})

/** A person needs this long to look at the page again, or its page to have time. */
const LATER_MS = 50
test.each(["before", "after"])(
  "a doubt that comes %s the file was given up is looked into without the file",
  async (when) => {
    const file = new AskingFile(new MemoryFile())
    const how = await run(file, function* (system) {
      const { store, w, locks } = system
      put(store, "/a", 1)
      yield* sync(system)
      const { reopened } = file
      const looks = spyOn(file, "isSiteKept")
      // The browser doesn't answer before the file has to go.
      file.isBusy = when === "before"
      if (when === "before") doubtFile(w)
      letGo(w)
      while (fileState(w) !== FileState.CLOSED) yield
      if (when === "after") doubtFile(w)
      if (when === "after") yield
      expect([isInDoubt(w), looks.mock.calls.length]).toEqual([false, 1])
      expect([file.reopened, locks]).toEqual([reopened, ["given"]])
      file.isBusy = false
      takeBack(w)
      yield* sync(system)
      expect(fileState(w)).toBe(FileState.OPEN)
    })
    expect(how).toBe(FINISHED)
  },
)

/** The browser answers this Worker while it is awake. Tells whether it has. */
function owesAnswer(file: EndingFile): () => boolean {
  file.owed = Bun.sleep(LATER_MS).then(() => void (file.owed = undefined))
  return () => file.owed === undefined
}
test("while the browser owes an answer about the site's data, the disk Worker doesn't sleep where none reaches it", async () => {
  const file = new EndingFile(new MemoryFile())
  const isAnswered = owesAnswer(file)
  const told: (number | undefined)[] = []
  const program: Program = function* ({ store, w }) {
    expect(isAnswered()).toBe(true)
    letGo(w)
    while (fileState(w) !== FileState.CLOSED) yield
    const isAnsweredAgain = owesAnswer(file)
    // The next turn is one of those in which it doesn't sleep.
    put(store, "/while", 1)
    yield
    expect(isAnsweredAgain()).toBe(true)
  }
  const onUnsaved = (refusal: number | undefined): void => {
    expect(file.looking).toBeDefined()
    told.push(refusal)
  }
  expect(await run(file, program, undefined, { onUnsaved })).toBe(FINISHED)
  expect(told).toEqual([0])
})

/** So often the disk Worker finds that its browser still owes an answer, which never comes. */
class SilentFile extends EndingFile {
  readonly answer = new Promise<void>(() => {})
  turns = 3
  override get looking(): Promise<void> | undefined {
    return this.turns-- > 0 ? this.answer : undefined
  }
}
test("a browser that owes its answer for good costs the disk Worker no memory with each sleep", async () => {
  const file = new SilentFile(new MemoryFile())
  // An open promise remembers everybody who waits for it.
  const waits = spyOn(file.answer, "then")
  const how = await run(file, function* () {
    while (file.turns >= 0) yield
  })
  expect([how, waits.mock.calls.length]).toEqual([FINISHED, 0])
})

test("a doubt while the file is given up that the sign can't settle keeps the disk Worker awake for as long as a clear can take", async () => {
  const file = new EndingFile(new MemoryFile())
  const how = await run(file, function* ({ w }) {
    letGo(w)
    while (fileState(w) !== FileState.CLOSED) yield
    // Its databases have never answered.
    file.sign = new SiteSign(() => new Promise(() => {}), undefined, 2 * LATER_MS)
    for (let doubt = 0; doubt < 2; doubt++) {
      // Firefox asks each Worker a moment after it has ended the connections, and finishes the clear only after that.
      let isHeard = false
      setTimeout(() => (isHeard = true), LATER_MS)
      doubtFile(w)
      yield
      expect([isHeard, isInDoubt(w), file.looking]).toEqual([true, false, undefined])
    }
  })
  expect(how).toBe(FINISHED)
})

test("a clear while the file is given up ends the mount at once, and nobody asks for the lock or the file again", async () => {
  const file = new CountingFile(new MemoryFile())
  const how = await run(file, function* (system) {
    const { store, w, locks } = system
    put(store, "/a", 1)
    letGo(w)
    while (fileState(w) !== FileState.CLOSED) yield
    const { asked } = file
    put(store, "/late", 2)
    const ticket = store.askSync()
    file.isCleared = true
    doubtFile(w)
    yield
    expect(store.waitSync(ticket)).toBe(-Errno.IO)
    expect(fileState(w)).toBe(FileState.CLEARED)
    expect([file.asked, file.reopened, locks]).toEqual([asked, 0, ["given"]])
  })
  expect(how).toContain("cleared")
})

test("a doubt that comes while the sign is asked, with the file given up, is another question", async () => {
  const file = new EndingFile(new MemoryFile())
  const how = await run(file, function* ({ w }) {
    letGo(w)
    while (fileState(w) !== FileState.CLOSED) yield
    spyOn(file, "isSiteKept").mockImplementationOnce(async () => {
      // The sign was still there, and right after that everything is cleared.
      file.isCleared = true
      doubtFile(w)
      return true
    })
    doubtFile(w)
    // In a browser the first sleep would end at once.
    yield
    yield
    expect(fileState(w)).toBe(FileState.CLEARED)
  })
  expect(how).toContain("cleared")
})

/** The browser needs this long for an answer, which is longer than the disk Worker waits when it is in a hurry. */
const ANSWER_MS = 20
test.each([
  { isRefused: true, isKept: true },
  { isRefused: true, isKept: false },
  { isRefused: false, isKept: true },
  { isRefused: false, isKept: false },
])(
  "a page that ends keeps its file until it is known what a doubt during the last save meant. Refused: $isRefused, still the site's: $isKept",
  async ({ isRefused, isKept }) => {
    const file = new EndingFile(new MemoryFile())
    const program: Program = function* ({ store, w }) {
      put(store, "/a", 1)
      const answered: (FileState | undefined)[] = []
      spyOn(file, "isCurrent").mockImplementation(async () => {
        await Bun.sleep(ANSWER_MS)
        answered.push(fileState(w))
        return isKept
      })
      const write = file.write.bind(file)
      spyOn(file, "write").mockImplementationOnce((from, options) => {
        doubtFile(w)
        if (isRefused) throw new DOMException("no room for now", "QuotaExceededError")
        return write(from, options)
      })
      letGoOnceSaved(w)
      while (fileState(w) === FileState.OPEN) yield
      expect(answered).toEqual([FileState.OPEN])
      expect(fileState(w)).toBe(isKept ? FileState.CLOSED : FileState.CLEARED)
      if (isKept) expect(isAllKept(store)).toBe(true)
      if (isKept) expect(valueOf(afterCrash(file.memory), "/a")).toBe(1)
    }
    expect(await run(file, program)).toContain(isKept ? FINISHED : "cleared")
  },
)
/** Its browser hasn't said yet what the site's sign is, and notes whether it had when the file was closed. */
class UnsignedFile extends EndingFile {
  signComing: Promise<void> | undefined = Bun.sleep(ANSWER_MS).then(
    () => void (this.signComing = undefined),
  )
  wasSigned: boolean | undefined
  override close(): void {
    this.wasSigned ??= !this.signComing
    super.close()
  }
}
test.each([
  { who: "that ends closes its file only once its sign is known", leave: letGoOnceSaved, is: true },
  { who: "that is hidden doesn't wait for that", leave: letGo, is: false },
])("a page $who", async ({ leave, is }) => {
  const file = new UnsignedFile(new MemoryFile())
  const how = await run(file, function* ({ store, w }) {
    put(store, "/a", 1)
    leave(w)
    while (fileState(w) !== FileState.CLOSED) yield
  })
  expect([how, file.wasSigned]).toEqual([FINISHED, is])
  expect(valueOf(afterCrash(file.memory), "/a")).toBe(1)
})
const SILENT = new Promise<never>(() => {})
test("a refused last save is retried while the site's sign is pending", async () => {
  const file = Object.assign(new EndingFile(new MemoryFile()), { signComing: SILENT })
  const told: (number | undefined)[] = []
  let giveUp: ReturnType<typeof setTimeout> | undefined
  let finish = (): void => {}
  const program: Program = function* ({ store, w }) {
    put(store, "/a", 1)
    file.memory.isDiskFull = true
    letGoOnceSaved(w)
    // End the wait even if the Worker never retries.
    finish = () => letGo(w)
    giveUp = setTimeout(() => {
      file.memory.isDiskFull = true
      finish()
    }, 5000)
    while (fileState(w) !== FileState.CLOSED) yield
  }
  const onUnsaved = (refusal: number | undefined): void => {
    told.push(refusal)
    if (refusal === undefined) return finish()
    file.memory.isDiskFull = false
  }
  try {
    expect(await run(file, program, undefined, { onUnsaved })).toBe(FINISHED)
    expect(told).toEqual([Errno.NOSPC, undefined])
    expect(valueOf(afterCrash(file.memory), "/a")).toBe(1)
  } finally {
    clearTimeout(giveUp)
  }
})

test.each([
  {
    what: "the file",
    keepSilent: (file: EndingFile) => spyOn(file, "isCurrent").mockReturnValue(SILENT),
  },
  {
    what: "the sign",
    keepSilent: (file: EndingFile) => Object.assign(file, { signComing: SILENT }),
  },
])(
  "a page that ends doesn't wait for a browser that is silent about $what any longer than it has time",
  async ({ keepSilent }) => {
    const file = new EndingFile(new MemoryFile())
    const how = await run(file, function* ({ store, w }) {
      put(store, "/a", 1)
      keepSilent(file)
      doubtFile(w)
      letGoOnceSaved(w)
      let before: FileState | undefined
      setTimeout(() => {
        before = fileState(w)
        letGo(w)
      }, 4 * ANSWER_MS)
      while (fileState(w) === FileState.OPEN) yield
      expect(before).toBe(FileState.OPEN)
      expect(valueOf(afterCrash(file.memory), "/a")).toBe(1)
    })
    expect(how).toBe(FINISHED)
  },
)

test("taking a volume back that somebody else wrote to ends the mount, and theirs stays whole", async () => {
  const file = new EndingFile(new MemoryFile())
  const how = await run(file, function* (system) {
    const { store, w } = system
    put(store, "/mine", 1)
    letGo(w)
    while (fileState(w) !== FileState.CLOSED) yield
    const { store: theirs, disk: other } = mounted(file.memory, SIZES)
    put(theirs, "/theirs", 7)
    expect(other.commit()).toBe(0)
    put(store, "/late", 2)
    const ticket = store.askSync()
    takeBack(w)
    while (Atomics.load(w, Head.SYNC_DONE) - ticket < 0) yield
    expect(store.waitSync(ticket)).toBe(-Errno.IO)
    expect(fileState(w)).toBe(FileState.CHANGED)
  })
  expect(how).toContain("somebody else has written")
  const after = afterCrash(file.memory)
  expect(valueOf(after, "/theirs")).toBe(7)
  expect(valueOf(after, "/mine")).toBe(1)
  expect(valueOf(after, "/late")).toBe(-Errno.NOENT)
})

test("reading a volume in between does not keep its owner from taking it back", async () => {
  const file = new EndingFile(new MemoryFile())
  const how = await run(file, function* (system) {
    const { store, w } = system
    put(store, "/mine", 1)
    letGo(w)
    while (fileState(w) !== FileState.CLOSED) yield
    mounted(file.memory, SIZES).disk.save()
    takeBack(w)
    put(store, "/late", 2)
    yield* sync(system)
  })
  expect(how).toBe(FINISHED)
  expect(valueOf(afterCrash(file.memory), "/late")).toBe(2)
})

test("after the site's data was cleared, a sync fails although the handle still takes everything", async () => {
  const file = new EndingFile(new MemoryFile())
  const how = await run(file, function* (system) {
    const { store, w } = system
    put(store, "/a", 1)
    yield* sync(system)
    file.isCleared = true
    doubtFile(w)
    put(store, "/a", 2)
    yield* sync(system, -Errno.IO)
    expect(fileState(w)).toBe(FileState.CLEARED)
    expect(file.reopened).toBe(0)
    // What is in memory can still be read.
    expect(valueOf(store, "/a")).toBe(2)
  })
  expect(how).toContain("cleared")
})

const MEANINGS = [
  { what: "nothing", isCleared: false, errno: 0, how: FINISHED },
  { what: "a clear", isCleared: true, errno: -Errno.IO, how: "cleared" },
] as const
test.each(MEANINGS)(
  "after a doubt that meant $what, no sync is done until the browser has answered",
  async ({ isCleared, errno, how }) => {
    const file = new AskingFile(new MemoryFile())
    const ended = await run(file, function* (system) {
      const { store, w } = system
      put(store, "/a", 1)
      yield* sync(system)
      file.isBusy = true
      doubtFile(w)
      put(store, "/a", 2)
      const ticket = store.askSync()
      const isDone = (): boolean => Atomics.load(w, Head.SYNC_DONE) - ticket >= 0
      let wasDone: boolean | undefined
      setTimeout(() => {
        wasDone = isDone()
        file.isCleared = isCleared
        file.isBusy = false
      }, LATER_MS)
      while (!isDone()) yield
      expect(wasDone).toBe(false)
      expect(store.waitSync(ticket)).toBe(errno)
    })
    expect(ended).toContain(how)
  },
)

/** Everything is cleared during the next save. Tells whether its sync is done by the time that the browser is asked for the file. */
function clearInSave(file: EndingFile, w: Int32Array): Promise<boolean> {
  const done = w[Head.SYNC_DONE]
  const found = Promise.withResolvers<boolean>()
  spyOn(file, "flush").mockImplementationOnce(() => {
    file.isCleared = true
    doubtFile(w)
    spyOn(file, "isCurrent").mockImplementation(async () => {
      found.resolve(w[Head.SYNC_DONE] !== done)
      return false
    })
  })
  return found.promise
}
test("a clear during a save is found out before the sync is done", async () => {
  const file = new EndingFile(new MemoryFile())
  // The program itself gets no turn between the two.
  let doneBefore: Promise<boolean> | undefined
  const how = await run(file, function* (system) {
    const { store, w } = system
    put(store, "/a", 1)
    yield* sync(system)
    doneBefore = clearInSave(file, w)
    put(store, "/a", 2)
    yield* sync(system, -Errno.IO)
  })
  expect(how).toContain("cleared")
  expect(await doneBefore).toBe(false)
})

test("a doubt also ends the syncs that were done while the page had no time", async () => {
  const file = new AskingFile(new MemoryFile())
  const how = await runWithClock(file, function* (system) {
    const { store, w } = system
    yield* untilBusy(system, file)
    expect(yield* isAnswered(system, () => put(store, "/before", 1))).toBe(true)
    expect(valueOf(afterCrash(file.memory), "/before")).toBe(1)
    doubtFile(w)
    const { flushes } = file
    expect(yield* isAnswered(system, () => put(store, "/after", 2))).toBe(false)
    expect([file.isBusy, file.flushes]).toEqual([true, flushes])
    file.isBusy = false
    yield* sync(system)
    expect(valueOf(afterCrash(file.memory), "/after")).toBe(2)
  })
  expect(how).toBe(FINISHED)
})

test("a sync that was being saved when the doubt came is not done, also while the page had no time", async () => {
  const file = new AskingFile(new MemoryFile())
  let wasSaving = false
  const how = await runWithClock(file, function* (system) {
    const { store, w } = system
    yield* untilBusy(system, file)
    expect(yield* isAnswered(system, () => put(store, "/before", 1))).toBe(true)
    expect(valueOf(afterCrash(file.memory), "/before")).toBe(1)
    const flush = file.flush.bind(file)
    spyOn(file, "flush").mockImplementationOnce(() => {
      flush()
      doubtFile(w)
      wasSaving = true
    })
    expect(yield* isAnswered(system, () => put(store, "/during", 2))).toBe(false)
    expect([wasSaving, file.isBusy]).toEqual([true, true])
    file.isBusy = false
    yield* sync(system)
    expect(valueOf(afterCrash(file.memory), "/during")).toBe(2)
  })
  expect(how).toBe(FINISHED)
})

test("while the file is in doubt a program hears only from the disk Worker that everything is saved", async () => {
  const how = await run(new EndingFile(new MemoryFile()), function* (system) {
    const { store, w } = system
    put(store, "/a", 1)
    yield* sync(system)
    expectSyncWait(store, false)
    doubtFile(w)
    expectSyncWait(store, true)
    yield* sync(system)
    expectSyncWait(store, false)
  })
  expect(how).toBe(FINISHED)
})

test("a doubt that comes while the browser is asked is another question", async () => {
  const file = new CountingFile(new MemoryFile())
  const how = await run(file, function* (system) {
    const { store, w } = system
    put(store, "/a", 1)
    yield* sync(system)
    const { asked } = file
    spyOn(file, "isCurrent").mockImplementationOnce(async () => {
      doubtFile(w)
      return true
    })
    doubtFile(w)
    // In a browser the first sleep would end at once.
    yield
    expect(isInDoubt(w)).toBe(true)
    yield
    expect([file.asked - asked, isInDoubt(w)]).toEqual([1, false])
  })
  expect(how).toBe(FINISHED)
})

test("a doubt that comes while the file is opened again is not forgotten", async () => {
  const file = new EndingFile(new MemoryFile())
  const program: Program = function* (system) {
    const { w } = system
    yield* sync(system)
    file.onReopen = () => {
      doubtFile(w)
      // The file is there again, and right after that everything is cleared.
      file.isCleared = true
    }
    file.isLost = true
    // Nobody asks for a sync, so the disk Worker has to look for itself.
    const end = performance.now() + 5000
    while (fileState(w) !== FileState.CLEARED && performance.now() < end) yield
  }
  expect(await run(file, program)).toContain("cleared")
})

test("programs read from the disk while the browser is asked after a doubt", async () => {
  const file = new AskingFile(new MemoryFile())
  const how = await runWithClock(file, function* (system) {
    const { w } = system
    const { row } = yield* bad(system)
    file.answers = 0
    doubtFile(w)
    while (!file.isBusy) yield
    yield* ask(system, row, 0)
    expect(w[LOAD + LoadField.STATE]).toBe(LoadState.DONE)
    file.isBusy = false
  })
  expect(how).toBe(FINISHED)
})

test("one doubt about the file is one question, and then the disk Worker sleeps until something changes", async () => {
  const file = new CountingFile(new MemoryFile())
  const how = await run(file, function* (system) {
    const { store, w, naps } = system
    put(store, "/a", 1)
    yield* sync(system)
    while (naps.at(-1) !== Infinity) yield
    const { asked } = file
    doubtFile(w)
    yield
    expect([file.asked - asked, naps.at(-1)]).toEqual([1, Infinity])
  })
  expect(how).toBe(FINISHED)
})

test("many changed pages are written without a flush. When the disk does not take them, its Worker sleeps until the next try", async () => {
  const memory = new MemoryFile()
  const how = await run(new EndingFile(memory), function* (system) {
    const { store, w, naps, disk } = system
    put(store, "/a", 1)
    yield* sync(system)
    const { flushes } = memory
    const many = (disk.at.pages >> 2) + 1
    put(store, "/b", 2, many)
    yield
    expect(w[Head.DIRTY_PAGE_COUNT]).toBe(0)
    expect(memory.flushes).toBe(flushes)
    // Not saved yet, so not forgotten either.
    expect(naps.at(-1)).toBeLessThan(1000)
    while (memory.flushes === flushes) yield
    memory.isDiskFull = true
    put(store, "/c", 3, many)
    yield* sync(system, -Errno.NOSPC)
    const slept = naps.length
    const until = performance.now() + 200
    // The time does not pass here while it sleeps, so it wakes at once each time. Only how long it wanted to sleep counts.
    while (performance.now() < until) yield
    expect(w[Head.DIRTY_PAGE_COUNT]).toBeGreaterThan(disk.at.pages >> 2)
    expect(naps.length).toBeGreaterThan(slept)
    expect(Math.max(...naps.slice(slept))).toBeGreaterThan(100)
    memory.isDiskFull = false
    yield* sync(system)
    const after = afterCrash(memory)
    expect([valueOf(after, "/b", many), valueOf(after, "/c", many)]).toEqual([2, 3])
  })
  expect(how).toBe(FINISHED)
})

test("a clear that nobody noticed is found out a second later", async () => {
  const file = new EndingFile(new MemoryFile())
  const how = await run(file, function* (system) {
    const { store, w, disk } = system
    // Else the file is asked about for that.
    while (disk.lacksAside)
      if (disk.needsRoomAside) disk.growForAside()
      else disk.setAside()
    file.isCleared = true
    const until = performance.now() + 1100
    while (performance.now() < until) yield
    put(store, "/a", 1)
    yield* sync(system, -Errno.IO)
    expect(fileState(w)).toBe(FileState.CLEARED)
  })
  expect(how).toContain("cleared")
})

test("a tab that only looked leaves no mark when it gives the file up, unless a program waits for a sync", async () => {
  for (const asks of [false, true]) {
    const memory = new MemoryFile()
    const { disk: first, store: writer } = mounted(memory, SIZES)
    put(writer, "/a", 1)
    expect(first.commit()).toBe(0)
    const how = await run(new EndingFile(memory), function* ({ store, w }) {
      const ticket = asks ? store.askSync() : 0
      letGo(w)
      while (fileState(w) !== FileState.CLOSED) yield
      expect(Atomics.load(w, Head.SYNC_DONE)).toBe(ticket)
    })
    expect(how).toBe(FINISHED)
    // The first tab comes back, and goes on only if nobody has written.
    expect(first.isStillMine()).toBe(!asks)
  }
})
