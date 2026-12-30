/** What the disk Worker does on a disk that takes nothing more: when it tries again, and what a power cut shows meanwhile. */
import { afterAll, expect, spyOn, test } from "bun:test"
import { Head, layoutOf, PAGE, PERMISSIONS } from "../../../kernel/tables/store.ts"
import { newStat, Errno } from "../../../kernel/tables/files.ts"
import { Answers } from "../../../store/disk/answers.ts"
import { Retries } from "../../../store/disk/retries.ts"
import { type Day, type DayProgram, liveDay, LoopFile, synced, afterPowerCut } from "../disk-day.ts"
import { MemoryFile } from "../memory-file.ts"
import { mounted } from "../mounted.ts"
import { put, valueOf } from "../one-value.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { expectRemoved, expectSync } from "./checked.ts"

await chooseForFile(afterAll)

const SIZES = { inodes: 256, dentries: 512, handles: 32, pages: 256 }
const QUIET_MS = 40
const SECOND_MS = 1000
/** Until the disk is asked only every 30 s. */
const LONG_MS = 100 * SECOND_MS
const MIB = 2 ** 20

/** More than any test expects. A Worker that asks without a pause would never let the clock go on. */
const TRIES_MOST = 5000
/** A disk that says when it is flushed, and when it is written to while it is full. */
class FullFile extends LoopFile {
  readonly tries: number[] = []
  readonly flushedAt: number[] = []
  /** So long the disk takes to say no. */
  slowMs = 0
  /** How the browser says that the device is full: by an error, or by writing less. */
  say: (() => number) | undefined
  now = (): number => 0
  spend = (_ms: number): void => {}
  override flush(): void {
    this.flushedAt.push(this.now())
    super.flush()
  }
  override write(from: Uint8Array, options: { at: number }): number {
    if (this.isDiskFull) {
      this.tries.push(this.now())
      this.spend(this.slowMs)
      this.isDiskFull = this.tries.length < TRIES_MOST
      if (this.say) return this.say()
    }
    return super.write(from, options)
  }
}
/** Two files are saved, `/new` is not, and the disk has been full for so long that it is hardly asked any more. */
async function longFull(
  goOn: (day: Day, file: FullFile) => ReturnType<DayProgram>,
  file = new FullFile(),
): Promise<void> {
  await liveDay(file, function* (day) {
    file.now = day.now
    file.spend = day.spend
    const { store } = day
    expect(put(store, "/old", 1, 20)).toBe(20 * PAGE)
    expect(put(store, "/other", 1, 20)).toBe(20 * PAGE)
    expect(yield* synced(day)).toBe(0)
    file.isDiskFull = true
    expect(put(store, "/new", 2, 8)).toBe(8 * PAGE)
    for (let ms = 0; ms < LONG_MS; ms += SECOND_MS) yield SECOND_MS
    file.tries.length = 0
    yield* goOn(day, file)
  })
}
const isSaved = ({ file }: Day, path: string, value: number): boolean =>
  valueOf(afterPowerCut(file), path) === value

/** What the browsers do with a write on a full device, and what a program hears. */
const FULL_DEVICES = {
  Chromium: {
    say: () => {
      throw new DOMException("No space left on device", "QuotaExceededError")
    },
    errno: Errno.NOSPC,
  },
  // Its number for the error comes back as a length.
  Firefox: { say: () => 32_631, errno: Errno.NOSPC },
  // Its handle is still alive. It says the same for errors of other kinds.
  WebKit: {
    say: () => {
      throw new DOMException("Failed to write to file", "InvalidStateError")
    },
    errno: Errno.IO,
  },
}
test.each(Object.entries(FULL_DEVICES))(
  "a delete brings the next try at once, with the error that %s has for a full device",
  async (_, { say, errno }) => {
    const full = new FullFile()
    full.say = say
    await longFull(function* (day, file) {
      expect(day.unsaved.at(-1)).toBe(errno)
      expectRemoved(day.store, "/old")
      file.isDiskFull = false
      yield QUIET_MS + 1
      expect(isSaved(day, "/new", 2)).toBe(true)
    }, full)
  },
)

test("a file that is deleted on a full disk makes room at once for what waits", async () => {
  await longFull(function* (day, file) {
    // The disk has room because the file is gone, and nobody says so.
    expectRemoved(day.store, "/old")
    file.isDiskFull = false
    yield QUIET_MS - 1
    expect(isSaved(day, "/new", 2)).toBe(false)
    yield 2
    expect(isSaved(day, "/new", 2)).toBe(true)
    expect(valueOf(afterPowerCut(file), "/old")).toBe(-Errno.NOENT)
  })
})

function changeMode({ store }: Day, mode: number): void {
  expect(store.chmod("/other", mode)).toBe(0)
  const stat = newStat()
  expect(store.stat("/other", false, stat)).toBe(0)
  expect(stat.mode & PERMISSIONS).toBe(mode)
}

test("a disk that stays full is asked once for each pause in what programs change, and not in between", async () => {
  await longFull(function* (day, file) {
    const { store } = day
    expectRemoved(store, "/old")
    yield QUIET_MS + 1
    const once = file.tries.length
    expect(once).toBeGreaterThan(0)
    expect(once).toBeLessThan(6)
    yield 5 * SECOND_MS
    expect(file.tries.length).toBe(once)
    // Without a pause, it is asked every 5 s.
    const end = day.now() + 20 * SECOND_MS
    for (let mode = 0; day.now() < end; mode ^= 1) {
      changeMode(day, 0o600 + mode)
      yield 10
    }
    expect(file.tries.length).toBeGreaterThan(once)
    expect(new Set(file.tries).size).toBeLessThan(7)
    // And everything is there once it has room.
    file.isDiskFull = false
    yield 30 * SECOND_MS
    expect(isSaved(day, "/new", 2)).toBe(true)
  })
})

test("a disk that takes long to refuse is kept busy a tenth of the time at most", async () => {
  await longFull(function* (day, file) {
    file.slowMs = 100
    const from = day.now()
    // After each of these pauses a try is due.
    for (let mode = 0; day.now() < from + 100 * SECOND_MS; mode ^= 1) {
      changeMode(day, 0o600 + mode)
      yield 2 * QUIET_MS
    }
    const busyMs = file.tries.length * file.slowMs
    expect(busyMs).toBeGreaterThan(5 * SECOND_MS)
    expect(busyMs / (day.now() - from)).toBeLessThan(0.11)
  })
})

test("programs that ask in vain do not put off the next try", async () => {
  const file = new FullFile()
  await liveDay(file, function* (day) {
    const { store } = day
    expect(put(store, "/old", 1)).toBe(PAGE)
    expect(yield* synced(day)).toBe(0)
    file.isDiskFull = true
    expect(put(store, "/new", 2)).toBe(PAGE)
    for (let i = 0; i < 20; i++) {
      expect(yield* synced(day)).toBe(-Errno.NOSPC)
      yield 10
    }
    file.isDiskFull = false
    yield 2 * SECOND_MS
    expect(isSaved(day, "/new", 2)).toBe(true)
  })
})

test("a try that takes long is followed by nine times that without one, unless it worked", () => {
  let ms = 5000
  const clock = spyOn(performance, "now").mockImplementation(() => ms)
  try {
    const w = new Int32Array(new SharedArrayBuffer(layoutOf(SIZES).bytes))
    const answers = new Answers(w)
    const retries = new Retries(w, answers)
    const tryFor = (tookMs: number, errno: number, isRefusing = errno !== 0): void => {
      retries.begin()
      ms += tookMs
      if (errno === 0) answers.saved()
      else answers.refused(errno)
      retries.end(isRefusing)
    }
    tryFor(200, Errno.NOSPC)
    expect(retries.restUntil).toBe(ms + 1800)
    expect(retries.at).toBe(ms + 1000)
    expect(retries.hasNews).toBe(false)
    w[Head.CHANGES] = 1
    expect(retries.hasNews).toBe(true)
    // Whatever the error is.
    tryFor(200, Errno.IO)
    expect(retries.waitsForNews).toBe(true)
    w[Head.CHANGES] = 2
    expect(retries.hasNews).toBe(true)
    // It took all there was, and has no room for more.
    tryFor(200, 0, true)
    expect(retries.restUntil).toBe(0)
    expect(retries.at).toBeGreaterThan(ms)
    tryFor(200, 0)
    expect(retries.restUntil).toBe(0)
    expect(retries.at).toBe(0)
    // The pauses are short again.
    tryFor(200, Errno.NOSPC)
    expect(retries.at).toBe(ms + 1000)
  } finally {
    clock.mockRestore()
  }
})

/** Each save finds some room, and it is never enough. */
class ScarceFile extends MemoryFile {
  /** Blocks for each save, and what is left of them for this one. */
  most = Infinity
  left = Infinity
  override write(from: Uint8Array, options: { at: number }): number {
    const blocks = from.length / PAGE
    if (blocks > this.left) throw new DOMException("no space left on device", "QuotaExceededError")
    this.left -= blocks
    return super.write(from, options)
  }
}

test("as long as the disk refuses a file's contents, a power cut shows what was saved before, and never the name alone", () => {
  const file = new ScarceFile()
  const { store } = mounted(file, SIZES)
  const sync = (): number => {
    file.left = file.most
    return store.sync()
  }
  expect(put(store, "/settings", 1)).toBe(PAGE)
  for (let i = 0; i < 8; i++) expect(put(store, `/${i}`, 1)).toBe(PAGE)
  expect(sync()).toBe(0)
  // The usual way to write a file anew. All records would fit, and the contents do not.
  file.most = 20
  expect(put(store, "/settings.new", 2, 40)).toBe(40 * PAGE)
  expect(sync()).toBe(-Errno.NOSPC)
  expect(store.rename("/settings.new", "/settings")).toBe(0)
  for (let i = 0; i < 40; i++) {
    expect(store.chmod(`/${i % 8}`, 0o600 + (i % 2))).toBe(0)
    expect(sync()).toBe(-Errno.NOSPC)
    expect(valueOf(afterPowerCut(file), "/settings")).toBe(1)
  }
  file.most = Infinity
  expect(sync()).toBe(0)
  expect(valueOf(afterPowerCut(file), "/settings")).toBe(2)
  expect(valueOf(afterPowerCut(file), "/settings.new")).toBe(-Errno.NOENT)
})

test("with enough free blocks nobody flushes for those of a deleted file", async () => {
  const file = new FullFile()
  await liveDay(file, function* (day) {
    file.now = day.now
    const { store } = day
    expect(put(store, "/old", 1, 20)).toBe(20 * PAGE)
    expect(yield* synced(day)).toBe(0)
    // Until room for deletions is set aside, which takes flushes too.
    yield 5 * SECOND_MS
    expect(file.flushedAt.length).toBeGreaterThan(1)
    expectRemoved(store, "/old")
    expect(yield* synced(day)).toBe(0)
    file.flushedAt.length = 0
    yield LONG_MS
    expect(file.flushedAt).toEqual([])
  })
})

/** A nearly full volume, on which just now more blocks wait to be free than are free. It had `count` files of 64 pages. */
async function muchDeleted(
  goOn: (day: Day, file: FullFile, count: number) => ReturnType<DayProgram>,
): Promise<void> {
  const file = new FullFile()
  await liveDay(file, function* (day) {
    file.now = day.now
    const { store } = day
    expect(put(store, "/keep", 1)).toBe(PAGE)
    expect(yield* synced(day)).toBe(0)
    file.limit = 12 * MIB
    let count = 0
    while (day.w[Head.FULL] === 0) {
      const wrote = put(store, `/${count}`, 1, 64)
      if (wrote === -Errno.NOSPC) break
      expect(wrote).toBe(64 * PAGE)
      expect(yield* synced(day)).toBe(0)
      count++
    }
    expect(day.w[Head.FULL]).toBe(Errno.NOSPC)
    // So that there is just room again, and nothing is refused.
    const first = 8
    expect(count).toBeGreaterThan(2 * first)
    for (let i = 0; i < first; i++) expectRemoved(store, `/${i}`)
    yield 5 * SECOND_MS
    expect(day.w[Head.FULL]).toBe(0)
    file.flushedAt.length = 0
    for (let i = first; i < count; i++) expectRemoved(store, `/${i}`)
    expect(yield* synced(day)).toBe(0)
    expect(file.flushedAt.length).toBe(1)
    file.flushedAt.length = 0
    yield* goOn(day, file, count)
  })
}

test("what was deleted on a nearly full disk is free before a program needs it", async () => {
  await muchDeleted(function* (day, { flushedAt }, count) {
    const { store } = day
    yield QUIET_MS - 2
    // Whoever has just synced is not made to wait for this.
    expect(flushedAt).toEqual([])
    yield 10
    expect(flushedAt.length).toBeGreaterThan(0)
    expect(flushedAt.length).toBeLessThan(6)
    flushedAt.length = 0
    // Nothing is left to flush for.
    yield 60 * SECOND_MS
    expect(flushedAt).toEqual([])
    // As much as was deleted fits again, with one flush for each sync.
    for (let i = 0; i < count - 2; i++) {
      expect(put(store, `/${i}`, 3, 64)).toBe(64 * PAGE)
      expect(yield* synced(day)).toBe(0)
      expect(flushedAt.length).toBe(i + 1)
    }
  })
})

test("a disk that takes nothing is asked once for what was deleted, and after a save that it refused only by that one", async () => {
  await muchDeleted(function* (day, file) {
    const { store } = day
    file.isDiskFull = true
    yield 10 * SECOND_MS
    // Nothing waits to be saved, so that is enough until programs change something.
    expect(file.tries.length).toBe(1)
    expect(put(store, "/new", 2)).toBe(PAGE)
    expect(yield* synced(day)).toBe(-Errno.NOSPC)
    file.tries.length = 0
    yield LONG_MS
    // After 1, 2, 4, 8, 16 and 30 seconds.
    expect(new Set(file.tries).size).toBeLessThan(8)
    file.isDiskFull = false
    yield 30 * SECOND_MS
    expect(isSaved(day, "/new", 2)).toBe(true)
  })
})

test("programs hear of all that a flush ahead has freed", () => {
  const { store, disk } = mounted(new MemoryFile(), SIZES)
  // A new tree with every commit.
  disk.checkpointAt = 1
  const w = store.w
  let freed = 0
  for (let round = 0; round < 10; round++) {
    expect(put(store, `/${round % 3}`, round + 1, 5)).toBe(5 * PAGE)
    expectSync(store)
    while (disk.step());
    for (let i = 0; i < 5; i++) {
      const before = Atomics.load(w, Head.DISK_FREE)
      disk.flushAhead()
      const free = Atomics.load(w, Head.DISK_FREE)
      expect(free).toBe(disk.space.unused + disk.volume.held.count)
      if (free > before) freed++
    }
  }
  expect(freed).toBeGreaterThan(0)
})
