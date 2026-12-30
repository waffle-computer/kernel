import { afterAll, expect, test } from "bun:test"
import { newStat, OpenFlag, Errno } from "../../../kernel/tables/files.ts"
import { PAGE } from "../../../kernel/tables/store.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { HandleLost, Unreadable } from "../../../store/disk/disk-file.ts"
import { APART } from "../../../store/disk/flushes.ts"
import { lostSince } from "../../../store/disk/disk-hold.ts"
import { R, readRoots } from "../../../store/disk/root.ts"
import { ROOT_BLOCKS, SEGMENT_BLOCKS } from "../../../store/disk/space.ts"
import { badAt } from "../bad-file.ts"
import { MemoryFile } from "../memory-file.ts"
import { type Mounted, mounted, type Sizes } from "../mounted.ts"
import { put, valueOf } from "../one-value.ts"
import { isContents, isLog, isRoot, Recorder, type Write } from "../recorder.ts"

await chooseForFile(afterAll)

/**
 * A mount writes the last commit again and has to leave a block out, because the device does not give it. The disk may never
 * have had that block. Then a later mount goes back to the commit before, unless a root record says that the last one counts. So
 * until that record cannot go missing any more, nothing may go where the commit before has its files. The device may not give the
 * newest record again either. So both have to say it, also before a sync answers.
 */
const SIZES: Sizes = { inodes: 256, pages: 256 }
const [OLD, NEW, NEWEST, NEXT] = [1, 2, 3, 4]
const HANG_MS = 120_000
/** More than any case here needs. */
const MOST_FLUSHES = 300

/** How many bytes there are of each write of the flush in which the power goes. */
const ARRIVALS: Record<string, (write: Write) => number> = {
  nothing: () => 0,
  everything: ({ bytes }) => bytes.length,
  "only contents": (write) => (isContents(write) ? write.bytes.length : 0),
  "all but the log": (write) => (isLog(write) ? 0 : write.bytes.length),
  "half of a root record": (write) => (isRoot(write) ? write.bytes.length / 2 : 0),
  "half of a root record and all else": (write) => write.bytes.length / (isRoot(write) ? 2 : 1),
}

/** Blocks that the device does not give, and flushes that fail. The system goes on showing what the disk never got. */
class LeavesOut extends Recorder {
  /** Each until all of it is written anew. */
  readonly bad = new Set<number>()
  /** The flush after so many others fails, in this way. */
  failsIn = Infinity
  failure: () => Error = () => new DOMException("the device fails", "UnknownError")
  private readonly failed = new Set<number>()
  /** Gets every disk that a power cut during a flush can leave, and which steps are missing there although their flushes had returned. */
  whenCut: ((cut: string, left: MemoryFile, missing: readonly number[]) => void) | undefined
  /** The next write that changes a root record stops in the middle with an error. */
  tearsRecord = false

  private badIn(at: number, length: number): number | undefined {
    return Array.from(this.bad).find(
      (block) => at < (block + 1) * PAGE && at + length > block * PAGE,
    )
  }
  /** The same record once more would leave nothing torn. */
  private changesRecord(bytes: Uint8Array, options: { at: number }): boolean {
    if (options.at >= ROOT_BLOCKS * PAGE) return false
    const there = new Uint8Array(bytes.length)
    super.read(there, options)
    return there.some((byte, i) => byte !== bytes[i])
  }
  override read(into: Uint8Array, options: { at: number }): number {
    if (this.badIn(options.at, into.length) !== undefined)
      throw new DOMException("bad block", "UnknownError")
    return super.read(into, options)
  }
  override write(from: Uint8Array, options: { at: number }): number {
    this.bad.delete(this.badIn(options.at, from.length) ?? -1)
    if (!this.tearsRecord || !this.changesRecord(from, options)) return super.write(from, options)
    this.tearsRecord = false
    super.write(from.subarray(0, from.length / 2), options)
    throw new DOMException("the device fails", "UnknownError")
  }
  override flush(): void {
    if (this.steps.length > MOST_FLUSHES) throw new Error("these flushes have no end")
    this.cut()
    if (this.failsIn-- > 0) return super.flush()
    this.failsIn = Infinity
    this.failed.add(this.steps.length - 1)
    this.steps.push([])
    throw this.failure()
  }

  /**
   * The last few flushes that have returned can be missing, although later writes are there. Any one of them shows whether an order
   * counts. A record that is written again with each of them is gone only when all are missing.
   */
  private cut(): void {
    if (!this.whenCut) return
    const returned = Array.from(this.steps.keys()).filter((step) => !this.failed.has(step))
    const unsure = returned.slice(0, -1).slice(-APART)
    for (const missing of [[], ...unsure.map((step) => [step]), unsure]) this.cutWithout(missing)
  }
  private cutWithout(missing: readonly number[]): void {
    const now = this.steps.length - 1
    const writes = this.steps[now]!
    const seen = new Set<string>()
    for (const [name, lengthOf] of Object.entries(ARRIVALS)) {
      const lengths = writes.map(lengthOf)
      // Many flushes bring no more than a root record. Then some of these leave the same disk.
      if (seen.has(lengths.join())) continue
      seen.add(lengths.join())
      const left = this.after(
        (step) => step < now && !missing.includes(step) && !this.failed.has(step),
      )
      for (const [i, write] of writes.entries())
        left.write(write.bytes.subarray(0, lengths[i]), write)
      left.flush()
      const cut = `flush ${now} with ${name}, without [${missing.join()}] before it`
      this.whenCut?.(cut, left, missing)
    }
  }
}

function blockOf({ store, disk }: Mounted, path: string): number {
  const stat = newStat()
  expect(store.stat(path, true, stat)).toBe(0)
  const block = disk.index.blockOf(stat.ino, 0)
  expect(block).toBeGreaterThan(0)
  return block
}
function save({ store }: Mounted, path: string, value: number, answer = 0): void {
  expect(put(store, path, value)).toBe(PAGE)
  expect(store.sync()).toBe(answer)
}
/** As many commits as can be missing after a power cut, without contents. */
function makeFolders({ store }: Mounted, name: string): void {
  for (let i = 0; i < APART; i++) {
    expect(store.mkdir(`/${name}${i}`, 0o755)).toBe(0)
    expect(store.sync()).toBe(0)
  }
}

interface Next extends Mounted {
  readonly file: LeavesOut
  /** A sync has answered that the new version of `/a` is saved, after the flush of this step. */
  answeredAt: number
  /** Where `/a` was before the last commit. */
  readonly before: number
  /** Power cuts since then that have taken `/a`, or what else `isKept` asks for. */
  readonly lost: readonly string[]
}
/** `isOldFine`: no sync has answered yet, or the power cut has taken what that answer counts on. */
type Kept = (left: Mounted, isOldFine: boolean) => boolean
const hasA: Kept = ({ store }, isOldFine) =>
  [NEW, NEWEST].concat(isOldFine ? OLD : []).includes(valueOf(store, "/a"))

/**
 * `/a` was saved, and then once more together with `/b`. That flush has failed. The next mount finds the commit, and the device does
 * not give it `/b`. `change` comes into the same commit.
 */
function afterFailedFlush(
  start = new MemoryFile(),
  isKept = hasA,
  change = (_first: Mounted): void => {},
): Next {
  const file = new LeavesOut(start)
  save(mounted(file, SIZES), "/a", OLD)
  const first = mounted(file, SIZES)
  // So long ago that a power cut cannot take this version of `/a` any more.
  makeFolders(first, "later")
  const before = blockOf(first, "/a")
  change(first)
  expect(put(first.store, "/a", NEW)).toBe(PAGE)
  file.failsIn = 0
  save(first, "/b", NEW, -Errno.IO)
  const lost: string[] = []
  const next = mounted(file, SIZES)
  file.bad.add(blockOf(next, "/b"))
  const all: Next = { file, before, lost, answeredAt: Infinity, ...next }
  file.whenCut = (cut, left, missing) => {
    const isOldFine = all.answeredAt === Infinity || missing.some((step) => step <= all.answeredAt)
    if (!isKept(mounted(left, SIZES), isOldFine)) lost.push(cut)
    // One missing flush alone adds nothing to that.
    const next = missing.length === 1 ? undefined : withoutNewest(left)
    if (next && !isKept(next, isOldFine)) lost.push(`${cut}, newest unread`)
  }
  return all
}
/** The block of the newest root record. */
const newestIn = (left: MemoryFile): number => readRoots(left)[0]![R.GENERATION]! % ROOT_BLOCKS
/** The power goes before the second record confirms the commit that made `/b`. */
function oneConfirmation(): MemoryFile {
  const start = new MemoryFile()
  const first = mounted(start, SIZES)
  expect(first.store.mkdir("/tmp", 0o755)).toBe(0)
  save(first, "/tmp/old", OLD)
  const next = afterFailedFlush(start)
  const { file } = next
  file.whenCut = undefined
  syncNothing(next)
  const left = file.after((step) => step < file.steps.length - 2)
  for (const block of file.bad) left.write(new Uint8Array(PAGE), { at: block * PAGE })
  return left
}

test.each(["/c", "/tmp"])(
  "when the only record that confirms /b can't be read, %s gets a fresh file number",
  (path) => {
    const left = oneConfirmation()
    const before = mounted(new MemoryFile(left), SIZES)
    const shown = newStat()
    expect(before.store.stat("/b", true, shown)).toBe(0)
    const file = new LeavesOut(left)
    file.bad.add(newestIn(left))
    const emptied = path === "/tmp" ? { name: "tmp", mode: 0o755, owner: 0 } : undefined
    const next = mounted(file, SIZES, emptied)
    const { store } = next
    expect(lostSince(store.w)).toBeDefined()
    expect(valueOf(store, "/b")).toBe(-Errno.NOENT)
    save(next, "/c", NEXT)
    const made = newStat()
    expect(store.stat(path, true, made)).toBe(0)
    expect(made.ino).toBeGreaterThan(shown.ino)
    const again = newStat()
    expect(mounted(file, SIZES).store.stat(path, true, again)).toBe(0)
    expect(again.ino).toBe(made.ino)
  },
)

/**
 * The next start when the device does not give the newest root record any more. Nothing when the other one is not whole, or leads to
 * a gap: such a start opens nothing, so nothing is lost by it.
 */
function withoutNewest(left: MemoryFile): Mounted | undefined {
  if (readRoots(left).length < ROOT_BLOCKS) return undefined
  try {
    return mounted(badAt(left, newestIn(left)), SIZES)
  } catch (error) {
    if (error instanceof Unreadable) return undefined
    throw error
  }
}
/** Nothing has changed, and a program asks whether all is saved. */
function syncNothing(next: Next, { store }: Mounted = next): void {
  expect(store.sync()).toBe(0)
  next.answeredAt = Math.min(next.answeredAt, next.file.steps.length - 2)
}

/** What comes between that mount and the first commit after it. Whoever makes that commit is the answer. */
const WAYS: Record<string, (next: Next) => Mounted> = {
  "comes at once": (next) => next,
  "comes after a sync that had nothing to save": (next) => {
    syncNothing(next)
    return next
  },
  "comes when the page has seen the doubt": (next) => {
    expect(next.disk.step()).toBe(true)
    expect(lostSince(next.store.w)).toBeDefined()
    next.disk.forgetLoss()
    return next
  },
  "comes after the file was opened again": (next) => {
    syncNothing(next)
    expect(next.disk.isStillMine()).toBe(true)
    return next
  },
  "comes after a sync of the file that was opened again": (next) => {
    syncNothing(next)
    expect(next.disk.isStillMine()).toBe(true)
    syncNothing(next)
    return next
  },
  "comes from another tab": (next) => {
    syncNothing(next)
    return mounted(next.file, SIZES)
  },
  "comes from another tab, after a sync there": (next) => {
    syncNothing(next)
    const last = mounted(next.file, SIZES)
    syncNothing(next, last)
    // Else the tab before could go on where this one does.
    expect(next.disk.isStillMine()).toBe(false)
    return last
  },
  "comes after two starts that saved nothing": ({ file, disk }) => {
    expect(disk.step()).toBe(true)
    expect(mounted(file, SIZES).disk.step()).toBe(true)
    return mounted(file, SIZES)
  },
}
test.each(Object.entries(WAYS))(
  "no power cut takes a saved file when the first commit after a left-out block %s",
  (_, wayTo) => {
    const next = afterFailedFlush()
    const last = wayTo(next)
    save(last, "/c", NEXT)
    // Where `/a` was before. Else this shows nothing.
    expect(blockOf(last, "/c")).toBe(next.before)
    // Until the other root record has been written too.
    for (let i = 0; i <= APART; i++) save(last, "/c", i)
    expect(next.lost).toEqual([])
  },
  HANG_MS,
)

test("a record that is written only in part does not go over the one that says that the commit is saved", () => {
  const next = afterFailedFlush()
  const { file } = next
  syncNothing(next)
  const last = mounted(file, SIZES)
  file.tearsRecord = true
  save(last, "/c", NEXT, -Errno.IO)
  expect(file.tearsRecord).toBe(false)
  expect(readRoots(file)).toHaveLength(1)
  // The tab is gone, and the device gives `/b` again, as it was before.
  const left = new MemoryFile(file)
  for (const block of file.bad) left.write(new Uint8Array(PAGE), { at: block * PAGE })
  expect(valueOf(mounted(left, SIZES).store, "/a")).toBe(NEW)
})

/** The disk after such a sync, when it never had `/b`. */
function withoutB(): MemoryFile {
  const next = afterFailedFlush()
  syncNothing(next)
  const left = new MemoryFile(next.file)
  for (const block of next.file.bad) left.write(new Uint8Array(PAGE), { at: block * PAGE })
  return left
}
test("the volume still opens when the device never gives the newest root record again", () => {
  const left = withoutB()
  const file = badAt(left, newestIn(left))
  const start = mounted(file, SIZES)
  // A read of `/b` fails.
  expect([valueOf(start.store, "/a"), valueOf(start.store, "/b")]).toEqual([NEW, NaN])
  expect(start.disk.step()).toBe(true)
  expect(lostSince(start.store.w)).toBeDefined()
  save(start, "/c", NEXT)
  const { store } = mounted(file, SIZES)
  expect([valueOf(store, "/a"), valueOf(store, "/c")]).toEqual([NEW, NEXT])
})

test(
  "it does not open without what a later start has saved, when only that record leads there",
  () => {
    const file = new LeavesOut(withoutB())
    const last = mounted(file, SIZES)
    expect(last.disk.volume.hasGap).toBe(true)
    const seen = { opened: 0, refused: 0 }
    const lost: string[] = []
    let saved = 0
    file.whenCut = (cut, left, missing) => {
      if (missing.length === 1 || readRoots(left).length < ROOT_BLOCKS) return
      const start = withoutNewest(left)
      seen[start ? "opened" : "refused"]++
      if (!start) return
      const isThere = missing.length > 0 || saved === 0 || valueOf(start.store, "/c") >= saved
      if (!isThere || valueOf(start.store, "/a") !== NEW) lost.push(cut)
    }
    for (let i = 1; i <= 2 * APART; i++) {
      save(last, "/c", i)
      saved = i
    }
    expect(lost).toEqual([])
    expect([seen.opened > 0, seen.refused > 0]).toEqual([true, true])
  },
  HANG_MS,
)

/** Flushes of a sync that has nothing to save: what `prove` writes, a record, as many as can be missing, and the other record. */
const OF_SYNC = 1 + 1 + APART + 1
test.each(Array.from({ length: OF_SYNC }, (_, i) => i))(
  "a sync is answered, and nothing is lost, when the browser has ended the file in flush %i of the sync before",
  (failsIn) => {
    const next = afterFailedFlush()
    const { file, disk, lost } = next
    const { whenCut } = file
    file.whenCut = undefined
    file.failure = () => new HandleLost("ended")
    file.failsIn = failsIn
    // As when a program asks. It gets its answer once the file is back.
    disk.save(true)
    expect(file.failsIn).toBe(Infinity)
    expect(disk.isStillMine()).toBe(true)
    syncNothing(next)
    file.whenCut = whenCut
    save(next, "/c", NEXT)
    expect(lost).toEqual([])
  },
  HANG_MS,
)

test.each([
  ["begins with writing the last commit again", 0],
  ["comes after that", 1],
])(
  "no other program hears that all is saved while such a sync still waits, when it %s",
  (_, steps) => {
    const next = afterFailedFlush()
    const { file, store, disk } = next
    for (let i = 0; i < steps; i++) expect(disk.step()).toBe(true)
    let isAsked = false
    store.onSync = () => {
      isAsked = true
      return 0
    }
    /** The kernel answers this one by itself, without asking the disk Worker, which is busy with the first sync. */
    const isAnswered = (): boolean => {
      isAsked = false
      return store.sync() === 0 && !isAsked
    }
    const early: boolean[] = []
    const flush = file.flush.bind(file)
    file.flush = () => {
      early.push(isAnswered())
      if (early.at(-1)) next.answeredAt = Math.min(next.answeredAt, file.steps.length - 2)
      flush()
    }
    disk.save(true)
    expect(early).toEqual(Array.from({ length: OF_SYNC - steps }, () => false))
    expect(isAnswered()).toBe(true)
    expect(next.lost).toEqual([])
  },
  HANG_MS,
)

/** A volume that says at each start that changes are missing, because no page has seen that yet. */
function withKnownLoss(): MemoryFile {
  const file = new Recorder()
  makeFolders(mounted(file, SIZES), "first")
  const beforeLast = file.steps.length - 3
  const left = file.after((step) => step !== beforeLast)
  const next = mounted(left, SIZES)
  expect(next.disk.loss).toBeDefined()
  save(next, "/z", NEXT)
  return left
}
test.each([
  ["nobody has seen", (): void => {}],
  [
    "the page has seen after a sync",
    (next: Next): void => {
      syncNothing(next)
      next.disk.forgetLoss()
    },
  ],
] as const)(
  "the same in a volume that tells of an older loss, which %s",
  (_, before) => {
    const next = afterFailedFlush(withKnownLoss())
    expect([next.disk.loss, next.disk.volume.hasGap]).toEqual([expect.anything(), false])
    before(next)
    save(next, "/c", NEXT)
    expect(blockOf(next, "/c")).toBe(next.before)
    expect(next.lost).toEqual([])
  },
  HANG_MS,
)

/** So long that the file gets shorter when it is gone. */
const LARGE = 64 * SEGMENT_BLOCKS
/** A volume with `/large` at its end, and with free blocks before that for all that comes later. */
function withLarge(): MemoryFile {
  const file = new MemoryFile()
  const volume = mounted(file, SIZES)
  for (const [path, pages] of [
    ["/before", APART * 2],
    ["/large", LARGE],
  ] as const) {
    expect(put(volume.store, path, OLD, pages)).toBe(pages * PAGE)
    expect(volume.store.sync()).toBe(0)
  }
  expect(volume.store.unlink("/before")).toBe(0)
  makeFolders(volume, "start")
  return file
}
/** `/large` is gone, or all of it is there. */
const hasEnd: Kept = ({ store }) => {
  const handle = store.open("/large", OpenFlag.READ, 0)
  if (handle < 0) return handle === -Errno.NOENT
  const into = new Uint8Array(PAGE)
  const count = store.read(handle, into, (LARGE - 1) * PAGE)
  store.close(handle)
  return count === PAGE && into[0] === OLD
}
test(
  "the file does not get shorter before that, although the last commit has deleted what is at its end",
  () => {
    const next = afterFailedFlush(withLarge(), hasEnd, ({ store }) =>
      expect(store.unlink("/large")).toBe(0),
    )
    const { file, lost } = next
    save(next, "/c", NEXT)
    expect(lostSince(next.store.w)).toBeDefined()
    expect(lost).toEqual([])
    // It does later, with the next blocks that come free.
    file.whenCut = undefined
    const size = file.getSize()
    for (let i = 0; i <= APART; i++) save(next, "/c", i)
    expect(file.getSize()).toBeLessThan(size)
  },
  HANG_MS,
)

/**
 * Flushes of a first save after a left-out block: what `prove` writes, then twice a record and as many as can be missing, and its
 * own.
 */
const ALL = 1 + 2 * (1 + APART) + 1
test.each(Array.from({ length: ALL }, (_, i) => i))(
  "the same when flush %i of the first save fails, and the start after that finds a block missing too",
  (failsIn) => {
    const { file, store, lost } = afterFailedFlush()
    const { whenCut } = file
    // The test before has looked at these.
    file.whenCut = undefined
    expect(put(store, "/a", NEWEST)).toBe(PAGE)
    expect(put(store, "/c", NEXT)).toBe(PAGE)
    file.failsIn = failsIn
    expect(store.sync()).toBe(-Errno.IO)
    file.whenCut = whenCut
    const last = mounted(file, SIZES)
    if (valueOf(last.store, "/c") === NEXT) file.bad.add(blockOf(last, "/c"))
    save(last, "/d", NEXT)
    expect(lost).toEqual([])
  },
  HANG_MS,
)
