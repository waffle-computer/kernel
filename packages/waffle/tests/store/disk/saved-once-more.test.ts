/** What a program changes while its tab saves for the last time and gives its file away. The page says nothing more meanwhile. */
import type { Programs } from "../programs.ts"
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test"
import { isDirty } from "../../../kernel/tables/disk.ts"
import { isAllSaved } from "../../../kernel/page/own-disk.ts"
import { SharedDisk } from "../../../store/disk/disk.ts"
import { fileState, letGo, takeBack } from "../../../store/disk/disk-hold.ts"
import { hasUnsaved, type StoreWords } from "../../../store/disk/unsaved.ts"
import { FileState, Head } from "../../../kernel/tables/store.ts"
import { afterPowerCut, type Day, liveDay, LoopFile, synced } from "../disk-day.ts"
import { put, valueOf } from "../one-value.ts"
import type { MemoryFile } from "../memory-file.ts"
import { chooseForFile } from "../../kernel/scene.ts"

await chooseForFile(afterAll)

const VALUE = 3
/** In the disk Worker's own time, which costs nothing. */
const MOST_MS = 10_000
/** The disk Worker has answered that ticket. */
const isAnswered = ({ w }: Day, ticket: number): boolean =>
  Atomics.load(w, Head.SYNC_DONE) - ticket >= 0
afterEach(() => mock.restore())
const pathOf = (change: number): string => `/change${change}`

const full = (): never => {
  throw new DOMException("no more room", "QuotaExceededError")
}
/** What the device does with the save after the first change. */
type Fault = (file: ChangingFile) => void
interface Course {
  /** So many of the last saves see a change while they go on. */
  readonly changes: number
  /** How long the flush of each last save takes. */
  readonly saveMs?: number
  /** The device takes nothing any more, from the first last save on. */
  readonly isFull?: boolean
  readonly duringWrite?: Fault
  readonly duringFlush?: Fault
}
/** A program changes something in the middle of each last save, once that has begun without it. */
class ChangingFile extends LoopFile {
  /** How many writes a full device has refused. */
  refusals = 0
  private made = 0
  private lastSave: { readonly day: Day; readonly course: Course } | undefined
  begin(day: Day, course: Course): void {
    this.lastSave = { day, course }
    this.flushes = 0
  }
  /** A save goes on that has begun after a change. */
  private get isOnceMore(): boolean {
    return this.made > 0 && this.lastSave !== undefined && !isDirty(this.lastSave.day.w)
  }
  override write(from: Uint8Array, options: { at: number }): number {
    if (this.lastSave?.course.isFull) this.refuse()
    if (this.isOnceMore) this.lastSave!.course.duringWrite?.(this)
    return super.write(from, options)
  }
  private refuse(): never {
    this.refusals++
    return full()
  }
  override flush(): void {
    if (this.isOnceMore) this.lastSave!.course.duringFlush?.(this)
    super.flush()
    if (!this.lastSave) return
    const { day, course } = this.lastSave
    // A save can flush before it takes what has changed.
    if (isDirty(day.w)) return
    day.spend(course.saveMs ?? 0)
    if (this.made < course.changes) put(day.store, pathOf(++this.made), VALUE)
  }
}
interface Closed {
  /** What a new page finds after a power cut. */
  readonly found: Programs
  readonly file: ChangingFile
  /** What the page says. */
  readonly isSaved: boolean
  /** How long the page had no file for others. */
  readonly tookMs: number
  /** How often the disk Worker was at a last save, also when that had nothing to write. */
  readonly lastSaves: number
}
const isThere = (store: Programs, change: number): boolean =>
  valueOf(store, pathOf(change)) === VALUE

async function lastSave(course: Course): Promise<Closed> {
  const saves = spyOn(SharedDisk.prototype, "save")
  const file = new ChangingFile()
  let closed: Closed | undefined
  await liveDay(file, function* (day) {
    const { store, w, now } = day
    put(store, "/before", 1)
    expect(yield* synced(day)).toBe(0)
    put(store, pathOf(0), VALUE)
    file.begin(day, course)
    const began = now()
    letGo(w)
    for (let ms = 0; ms < MOST_MS && fileState(w) !== FileState.CLOSED; ms++) yield 1
    const words: StoreWords = { w, at: store.at }
    closed = {
      found: afterPowerCut(file),
      file,
      isSaved: isAllSaved(words),
      tookMs: now() - began,
      lastSaves: saves.mock.calls.filter(([, isLast]) => isLast).length,
    }
    expect(fileState(w)).toBe(FileState.CLOSED)
    // The page is never told that all is saved when it isn't.
    expect(isAllSaved(words) && hasUnsaved(words)).toBe(false)
  })
  return closed!
}

test("what a program changes during the last save is saved too", async () => {
  const { found, isSaved } = await lastSave({ changes: 1 })
  expect([isThere(found, 0), isThere(found, 1), isSaved]).toEqual([true, true, true])
})
test("a last save during which nothing changes is not done again", async () => {
  const { file, lastSaves, isSaved } = await lastSave({ changes: 0 })
  expect([file.flushes, lastSaves, isSaved]).toEqual([1, 1, true])
})
test("a program that never stops writing doesn't keep the file from others, and the page says that not all is saved", async () => {
  const { found, lastSaves, isSaved } = await lastSave({ changes: Infinity })
  expect([isThere(found, 0), isThere(found, 1), isThere(found, 2)]).toEqual([true, true, false])
  expect([lastSaves, isSaved]).toEqual([2, false])
})
test("a last save that took long is not done again, because a page that is left doesn't wait for it", async () => {
  const { found, isSaved, tookMs } = await lastSave({ changes: 1, saveMs: 200 })
  expect([isThere(found, 0), isThere(found, 1), isSaved]).toEqual([true, false, false])
  expect(tookMs).toBeLessThan(250)
})
test.each([
  { saveMs: 124, isOnceMore: true },
  { saveMs: 125, isOnceMore: false },
])(
  "a last save that took $saveMs ms is done once more: $isOnceMore",
  async ({ saveMs, isOnceMore }) => {
    const { found, isSaved, lastSaves } = await lastSave({ changes: 1, saveMs })
    expect([isThere(found, 0), isThere(found, 1), isSaved]).toEqual([true, isOnceMore, isOnceMore])
    expect(lastSaves).toBe(isOnceMore ? 2 : 1)
  },
)
test("a page that somebody looks at again during the second save keeps its file, and has saved both changes", async () => {
  const file = new ChangingFile()
  let isSeen = false
  await liveDay(file, function* (day) {
    const { store, w, locks } = day
    put(store, "/before", 1)
    expect(yield* synced(day)).toBe(0)
    put(store, pathOf(0), VALUE)
    file.begin(day, {
      changes: 1,
      duringFlush: () => {
        isSeen = true
        takeBack(w)
      },
    })
    letGo(w)
    yield MOST_MS
    expect(isSeen).toBe(true)
    expect([fileState(w), file.isLost, locks]).toEqual([FileState.OPEN, false, []])
    const found = afterPowerCut(file)
    expect([isThere(found, 0), isThere(found, 1)]).toEqual([true, true])
    // Its programs are served as before.
    put(store, "/after", VALUE)
    expect(yield* synced(day)).toBe(0)
    expect(valueOf(afterPowerCut(file), "/after")).toBe(VALUE)
  })
})

const broken = (): never => {
  throw new Error("the device failed")
}
test.each<{ how: string; course: Omit<Course, "changes"> }>([
  { how: "refuses the save after it", course: { duringWrite: full } },
  { how: "fails to write it", course: { duringWrite: broken } },
  { how: "fails to flush it", course: { duringFlush: broken } },
])(
  "the first last save stays, and the page says that not all is saved, when the disk $how",
  async ({ course }) => {
    let faults = 0
    const counted = (fault: Fault | undefined): Fault | undefined =>
      fault && ((file) => (faults++, fault(file)))
    const { duringWrite, duringFlush } = course
    const { found, isSaved } = await lastSave({
      changes: 1,
      duringWrite: counted(duringWrite),
      duringFlush: counted(duringFlush),
    })
    expect(faults).toBeGreaterThan(0)
    expect([isThere(found, 0), isThere(found, 1), isSaved]).toEqual([true, false, false])
  },
)
test("a disk that refuses the last save is not asked once more", async () => {
  const { file, lastSaves, isSaved } = await lastSave({ changes: 0, isFull: true })
  // One save can try more than once.
  expect(file.refusals).toBeGreaterThan(0)
  expect([lastSaves, isSaved]).toEqual([1, false])
})

/** Which sectors that were not flushed yet the disk has all the same. */
const KEPT: readonly { which: string; keeps: (sector: number) => boolean }[] = [
  { which: "nothing", keeps: () => false },
  { which: "every second sector", keeps: (sector) => sector % 2 === 0 },
  { which: "every other second sector", keeps: (sector) => sector % 2 === 1 },
]
test.each(KEPT)(
  "a browser that ends the disk Worker in the second save leaves the first one whole. The disk has $which of it",
  async ({ keeps }) => {
    let cut: MemoryFile | undefined
    let saidThen: boolean | undefined
    let words: StoreWords | undefined
    const file = new ChangingFile()
    await liveDay(file, function* (day) {
      const { store, w } = day
      words = { w, at: store.at }
      put(store, "/before", 1)
      expect(yield* synced(day)).toBe(0)
      put(store, pathOf(0), VALUE)
      file.begin(day, {
        changes: 1,
        duringFlush: () => {
          cut ??= file.crashed(keeps)
          saidThen ??= isAllSaved(words!)
        },
      })
      letGo(w)
      for (let ms = 0; ms < MOST_MS && fileState(w) !== FileState.CLOSED; ms++) yield 1
    })
    expect(cut).toBeDefined()
    expect(isThere(afterPowerCut(cut!), 0)).toBe(true)
    expect(saidThen).toBe(false)
  },
)
test("a program that waits for a sync which it asked for during the last save gets its answer", async () => {
  const file = new ChangingFile()
  let answered: boolean | undefined
  await liveDay(file, function* (day) {
    const { store, w } = day
    put(store, "/before", 1)
    expect(yield* synced(day)).toBe(0)
    put(store, pathOf(0), VALUE)
    let ticket: number | undefined
    file.begin(day, { changes: 1 })
    const { flush } = file
    file.flush = () => {
      flush.call(file)
      ticket ??= store.askSync()
    }
    letGo(w)
    for (let ms = 0; ms < MOST_MS && fileState(w) !== FileState.CLOSED; ms++) yield 1
    answered = isAnswered(day, ticket!)
  })
  expect(answered).toBe(true)
})
