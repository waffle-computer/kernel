/** What the disk Worker does on a disk that takes nothing more: when it tries again, and what it keeps meanwhile. */
import { expect, spyOn, test } from "bun:test"
import {
  checkDisk,
  Head,
  layoutOf,
  PAGE,
  ROOT_INO,
  StoreErrno as Errno,
} from "../../kernel/core.ts"
import { Answers } from "../../../store/disk/answers.ts"
import { Retries } from "../../../store/disk/retries.ts"
import {
  afterPowerCut,
  type Day,
  type DayProgram,
  liveDay,
  LoopFile,
  put,
  SIZES,
  synced,
  valueOf,
} from "../disk-day.ts"
import { MemoryFile } from "../memory-file.ts"
import { mounted } from "../mounted.ts"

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
    }
    return super.write(from, options)
  }
}
/** Two files are saved, `/new` is not, and the disk has been full for so long that it is hardly asked any more. */
async function longFull(goOn: (day: Day, file: FullFile) => ReturnType<DayProgram>): Promise<void> {
  const file = new FullFile()
  await liveDay(file, function* (day) {
    file.now = day.now
    file.spend = day.spend
    const { store } = day
    put(store, "/old", 1, 20)
    put(store, "/other", 1, 20)
    expect(yield* synced(day)).toBe(0)
    file.isDiskFull = true
    put(store, "/new", 2, 8)
    for (let ms = 0; ms < LONG_MS; ms += SECOND_MS) yield SECOND_MS
    file.tries.length = 0
    yield* goOn(day, file)
  })
}
const isSaved = ({ file }: Day, path: string, value: number): boolean =>
  valueOf(afterPowerCut(file), path) === value

test("a file that is deleted on a full disk makes room at once for what waits", async () => {
  await longFull(function* (day, file) {
    // The disk has room because the file is gone, and nobody says so.
    expect(day.store.unlink(ROOT_INO, "/old")).toBe(0)
    file.isDiskFull = false
    yield QUIET_MS - 1
    expect(isSaved(day, "/new", 2)).toBe(false)
    yield 2
    expect(isSaved(day, "/new", 2)).toBe(true)
    expect(valueOf(afterPowerCut(file), "/old")).toBe(-Errno.NOENT)
  })
})

test("a disk that stays full is asked once for each pause in what programs change, and not in between", async () => {
  await longFull(function* (day, file) {
    const { store } = day
    expect(store.unlink(ROOT_INO, "/old")).toBe(0)
    yield QUIET_MS + 1
    const once = file.tries.length
    expect(once).toBeGreaterThan(0)
    expect(once).toBeLessThan(6)
    yield 5 * SECOND_MS
    expect(file.tries.length).toBe(once)
    // Without a pause, it is asked every 5 s.
    const end = day.now() + 20 * SECOND_MS
    for (let mode = 0; day.now() < end; mode ^= 1) {
      expect(store.chmod(ROOT_INO, "/other", 0o600 + mode)).toBe(0)
      yield 10
    }
    expect(new Set(file.tries).size).toBeLessThan(7)
    // And everything is there once it has room.
    file.isDiskFull = false
    yield 30 * SECOND_MS
    expect(isSaved(day, "/new", 2)).toBe(true)
  })
})

test("a disk that takes long to refuse is kept busy a tenth of the time at most", async () => {
  await longFull(function* (day, file) {
    const { store } = day
    file.slowMs = 100
    const from = day.now()
    // After each of these pauses a try is due.
    for (let mode = 0; day.now() < from + 100 * SECOND_MS; mode ^= 1) {
      expect(store.chmod(ROOT_INO, "/other", 0o600 + mode)).toBe(0)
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
    put(store, "/old", 1)
    expect(yield* synced(day)).toBe(0)
    file.isDiskFull = true
    put(store, "/new", 2)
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
    // Nothing that a program changes helps a disk that fails.
    tryFor(200, Errno.IO)
    expect(retries.waitsForNews).toBe(false)
    w[Head.CHANGES] = 2
    expect(retries.hasNews).toBe(false)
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

/**
 * On a system that writes every block to a new place, and has the old one back only after a commit of its own. So each save
 * finds some room, and it is never enough.
 */
class ScarceFile extends MemoryFile {
  /** Blocks for each save, and what is left of them for this one. */
  most = Infinity
  left = Infinity
  override write(from: Uint8Array, options: { at: number }): number {
    this.left -= from.length / PAGE
    if (this.left < 0) throw new DOMException("no space left on device", "QuotaExceededError")
    return super.write(from, options)
  }
}
const REFUSALS = {
  "takes no write": { refuse: (file: MemoryFile) => void (file.isDiskFull = true), waits: true },
  // Its log goes on in the segments that the file has.
  "does not let the file grow": {
    refuse: (file: MemoryFile) => void (file.limit = file.getSize()),
    waits: false,
  },
  // All records that may wait would fit, and the 200 changed pages do not.
  "has too little room for a save": {
    refuse: (file: ScarceFile) => void (file.most = 180),
    waits: true,
  },
}
const { inode, handle } = layoutOf(SIZES)
/** As many words of records as wait at most: a segment of the log, and one save of all rows. */
const [WAIT_LONG, WAIT_MOST] = [MIB / 8, MIB / 8 + handle - inode]
for (const [how, { refuse, waits }] of Object.entries(REFUSALS)) {
  test(`while the disk ${how}, programs can go on for ever, and the store does not grow`, () => {
    const file = new ScarceFile()
    const { store, disk } = mounted(file, SIZES)
    const sync = (): number => {
      file.left = file.most
      return store.sync()
    }
    for (let i = 0; i < 40; i++) put(store, `/${i}`, 1, 5)
    expect(sync()).toBe(0)
    refuse(file)
    for (let i = 0; i < 40 && put(store, `/full ${i}`, 2, 5) > 0; i++);
    let most = 0
    let names = ["/0", "/moved"]
    let refused = 0
    for (let i = 0; i < 12_000; i++) {
      const errno = store.rename(ROOT_INO, names[0]!, ROOT_INO, names[1]!)
      // Once the tables hold all that can wait, only what needs no row works.
      if (errno === 0) names = names.toReversed()
      else refused = Math.min(refused, errno)
      expect(store.chmod(ROOT_INO, names[0]!, 0o600 + (i % 2))).toBe(0)
      sync()
      most = Math.max(most, disk.waitingWords)
    }
    expect([0, -Errno.NOSPC]).toContain(refused)
    expect(most > WAIT_LONG).toBe(waits)
    expect(most).toBeLessThan(WAIT_MOST)
    expect(store.unlink(ROOT_INO, "/1")).toBe(0)
    file.isDiskFull = false
    file.limit = Infinity
    file.most = Infinity
    expect(sync()).toBe(0)
    expect(disk.waitingWords).toBe(0)
    expect(checkDisk(store, disk)).toEqual([])
    const found = afterPowerCut(file)
    expect(names.map((name) => valueOf(found, name))).toEqual([1, -Errno.NOENT])
    expect(valueOf(found, "/1")).toBe(-Errno.NOENT)
    expect(valueOf(found, "/39")).toBe(1)
    expect(valueOf(found, "/full 0")).toBe(2)
  })
}

/** A nearly full volume, on which just now more blocks wait to be free than are free. It had `count` files of 64 pages. */
async function muchDeleted(
  goOn: (day: Day, file: FullFile, count: number) => ReturnType<DayProgram>,
): Promise<void> {
  const file = new FullFile()
  await liveDay(file, function* (day) {
    file.now = day.now
    const { store } = day
    put(store, "/keep", 1)
    expect(yield* synced(day)).toBe(0)
    file.limit = 12 * MIB
    let count = 0
    while (day.w[Head.FULL] === 0 && put(store, `/${count}`, 1, 64) > 0) {
      expect(yield* synced(day)).toBe(0)
      count++
    }
    // So that there is just room again, and nothing is refused.
    const first = 8
    expect(count).toBeGreaterThan(2 * first)
    for (let i = 0; i < first; i++) expect(store.unlink(ROOT_INO, `/${i}`)).toBe(0)
    yield 5 * SECOND_MS
    expect(day.w[Head.FULL]).toBe(0)
    file.flushedAt.length = 0
    for (let i = first; i < count; i++) expect(store.unlink(ROOT_INO, `/${i}`)).toBe(0)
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
    put(store, "/new", 2)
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
    put(store, `/${round % 3}`, round + 1, 5)
    expect(store.sync()).toBe(0)
    while (disk.step());
    for (let i = 0; i < 5; i++) {
      const before = Atomics.load(w, Head.DISK_FREE)
      disk.freeSome()
      const free = Atomics.load(w, Head.DISK_FREE)
      expect(free).toBe(disk.space.unused + disk.volume.held.count)
      if (free > before) freed++
    }
  }
  expect(freed).toBeGreaterThan(0)
})
