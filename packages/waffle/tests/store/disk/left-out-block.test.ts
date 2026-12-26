import { afterAll, expect, test } from "bun:test"
import { newStat, OpenFlag, PAGE, StoreErrno as Errno } from "../../kernel/core.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { APART } from "../../../store/disk/flushes.ts"
import { lostSince } from "../../../store/disk/disk-hold.ts"
import { SEGMENT_BLOCKS } from "../../../store/disk/space.ts"
import { MemoryFile } from "../memory-file.ts"
import { type Mounted, mounted, type Sizes } from "../mounted.ts"
import { put, valueOf } from "../one-value.ts"
import { isContents, isLog, Recorder, type Write } from "../recorder.ts"

await chooseForFile(afterAll)

/**
 * A mount writes the last commit again and has to leave a block out, because the device does not give it. The disk may never
 * have had that block. Then a later mount goes back to the commit before, unless a root record says that the last one counts. So
 * until that record cannot go missing any more, nothing may go where the commit before has its files.
 */
const SIZES: Sizes = { inodes: 256, pages: 256 }
const [OLD, NEW, NEWEST, NEXT] = [1, 2, 3, 4]
const HANG_MS = 120_000

/** Which writes of the flush in which the power goes are on the disk. */
const ARRIVALS: Record<string, (write: Write) => boolean> = {
  nothing: () => false,
  everything: () => true,
  "only contents": isContents,
  "all but the log": (write) => !isLog(write),
}

/** Blocks that the device does not give, and flushes that fail. The system goes on showing what the disk never got. */
class LeavesOut extends Recorder {
  /** Each until all of it is written anew. */
  readonly bad = new Set<number>()
  /** The flush after so many others fails. */
  failsIn = Infinity
  private readonly failed = new Set<number>()
  /** Gets every disk that a power cut during a flush can leave. */
  whenCut: ((cut: string, left: MemoryFile) => void) | undefined

  private badIn(at: number, length: number): number | undefined {
    return Array.from(this.bad).find(
      (block) => at < (block + 1) * PAGE && at + length > block * PAGE,
    )
  }
  override read(into: Uint8Array, options: { at: number }): number {
    if (this.badIn(options.at, into.length) !== undefined)
      throw new DOMException("bad block", "UnknownError")
    return super.read(into, options)
  }
  override write(from: Uint8Array, options: { at: number }): number {
    this.bad.delete(this.badIn(options.at, from.length) ?? -1)
    return super.write(from, options)
  }
  override flush(): void {
    this.cut()
    if (this.failsIn-- > 0) return super.flush()
    this.failsIn = Infinity
    this.failed.add(this.steps.length - 1)
    this.steps.push([])
    throw new DOMException("the device fails", "UnknownError")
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
    for (const [name, arrives] of Object.entries(ARRIVALS)) {
      const left = this.after((step, write) => {
        if (step === now) return arrives(write)
        return !missing.includes(step) && !this.failed.has(step)
      })
      this.whenCut?.(`flush ${now} with ${name}, without [${missing.join()}] before it`, left)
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
  /** Where `/a` was before the last commit. */
  readonly before: number
  /** Power cuts since then that have taken `/a`, or what else `isKept` asks for. */
  readonly lost: readonly string[]
}
type Kept = (left: Mounted) => boolean
/** Whatever is missing, one of its versions is there. */
const hasA: Kept = ({ store }) => [OLD, NEW, NEWEST].includes(valueOf(store, "/a"))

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
  file.whenCut = (cut, left) => void (isKept(mounted(left, SIZES)) || lost.push(cut))
  const next = mounted(file, SIZES)
  file.bad.add(blockOf(next, "/b"))
  return { file, before, lost, ...next }
}

/** What comes between that mount and the first commit after it. Whoever makes that commit is the answer. */
const WAYS: Record<string, (next: Next) => Mounted> = {
  "comes at once": (next) => next,
  "comes after a sync that had nothing to save": (next) => {
    expect(next.store.sync()).toBe(0)
    return next
  },
  "comes when the page has seen the doubt": (next) => {
    expect(next.disk.step()).toBe(true)
    expect(lostSince(next.store.w)).toBeDefined()
    next.disk.forgetLoss()
    return next
  },
  "comes after the file was opened again": (next) => {
    expect(next.store.sync()).toBe(0)
    expect(next.disk.isStillMine()).toBe(true)
    return next
  },
  "comes from another tab": (next) => {
    expect(next.store.sync()).toBe(0)
    return mounted(next.file, SIZES)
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
test(
  "the same in a volume that tells of an older loss already",
  () => {
    const next = afterFailedFlush(withKnownLoss())
    expect([next.disk.loss, next.disk.volume.hasGap]).toEqual([expect.anything(), false])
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

/** Flushes of a first save after a left-out block: what `prove` writes, the record, as many as can be missing, and its own. */
const ALL = 1 + 1 + APART + 1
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
