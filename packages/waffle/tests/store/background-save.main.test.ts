/** When changes are saved that no program asks to save. The times are those of `docs/storage.md` and of the kernel before this one. */
import { expect, test } from "bun:test"
import { OpenFlag, ROOT_INO, StoreErrno as Errno } from "../kernel/core.ts"
import { afterPowerCut, type Day, liveDay, LoopFile, put, synced, valueOf } from "./disk-day.ts"

/** After the last change. */
const QUIET_MS = 40
/** After the first one that is not saved, however busy the programs are. */
const LATEST_MS = 5000
const EVERY_MS = 2
const WINDOWS = 2
const SECOND_MS = 1000

const saved = ({ file }: Day, path: string): number => valueOf(afterPowerCut(file), path)

test("a change is on the disk 40 ms after the last one, and not before", async () => {
  await liveDay(new LoopFile(), function* (day) {
    const { store } = day
    put(store, "/a", 1)
    yield QUIET_MS - 1
    // Another change begins the pause anew.
    put(store, "/a", 2)
    yield QUIET_MS - 1
    expect(saved(day, "/a")).toBe(-Errno.NOENT)
    yield 2
    expect(saved(day, "/a")).toBe(2)
  })
})

test("programs that write without a pause have their changes on the disk every 5 s", async () => {
  await liveDay(new LoopFile(), function* (day) {
    const { store, file, now } = day
    const flushes = file.flushes
    for (let window = 1; window <= WINDOWS; window++) {
      const value = window
      const end = now() + LATEST_MS
      while (now() < end) {
        expect(put(store, "/a", value)).toBeGreaterThan(0)
        yield EVERY_MS
      }
      // One more look of the disk Worker, which counts from when it has seen the first change.
      yield EVERY_MS
      expect(saved(day, "/a")).toBe(value)
    }
    // A commit for each write would be thousands of them.
    expect(file.flushes - flushes).toBeLessThanOrEqual(2 * WINDOWS)
  })
})

test("a sync in between does not put off what is written after it", async () => {
  await liveDay(new LoopFile(), function* (day) {
    const { store } = day
    put(store, "/a", 1)
    yield QUIET_MS / 2
    expect(yield* synced(day)).toBe(0)
    put(store, "/b", 2)
    expect(saved(day, "/a")).toBe(1)
    expect(saved(day, "/b")).toBe(-Errno.NOENT)
    yield QUIET_MS + 1
    expect(saved(day, "/b")).toBe(2)
  })
})

test("changes of names and modes are saved like contents", async () => {
  await liveDay(new LoopFile(), function* (day) {
    const { store } = day
    put(store, "/a", 1)
    put(store, "/gone", 1)
    expect(yield* synced(day)).toBe(0)
    const changes = [
      () => store.chmod(ROOT_INO, "/a", 0o600),
      () => store.rename(ROOT_INO, "/a", ROOT_INO, "/b"),
      () => store.unlink(ROOT_INO, "/gone"),
      () => store.mkdir(ROOT_INO, "/new", 0o755),
      () => store.symlink("b", ROOT_INO, "/link"),
    ]
    for (const change of changes) {
      const { flushes } = day.file
      expect(change()).toBe(0)
      yield QUIET_MS + 1
      expect(day.file.flushes).toBe(flushes + 1)
    }
    const found = afterPowerCut(day.file)
    expect(valueOf(found, "/link")).toBe(1)
    expect(valueOf(found, "/gone")).toBe(-Errno.NOENT)
    expect(found.unlink(ROOT_INO, "/new")).toBe(-Errno.ISDIR)
  })
})

test("programs that only read, or whose calls are refused, cause no write", async () => {
  await liveDay(new LoopFile(), function* (day) {
    const { store, file } = day
    put(store, "/a", 1)
    expect(yield* synced(day)).toBe(0)
    yield SECOND_MS
    const { flushes } = file
    const refused = [
      () => store.mkdir(ROOT_INO, "/a", 0o755),
      () => store.unlink(ROOT_INO, "/none"),
      () => store.rename(ROOT_INO, "/none", ROOT_INO, "/other"),
      () => store.open(ROOT_INO, "/a", OpenFlag.CREAT | OpenFlag.EXCL | OpenFlag.WRITE, 0o644),
    ]
    for (const call of refused) {
      expect(call()).toBeLessThan(0)
      expect(valueOf(store, "/a")).toBe(1)
      yield 2 * LATEST_MS
    }
    expect(file.flushes).toBe(flushes)
  })
})

test("a disk that was full is asked again by itself, less and less often", async () => {
  await liveDay(new LoopFile(), function* (day) {
    const { store, file, now } = day
    put(store, "/old", 1, 4)
    expect(yield* synced(day)).toBe(0)
    let tries: number[] = []
    const write = file.write.bind(file)
    file.write = (from, options) => {
      if (file.isDiskFull) tries.push(now())
      return write(from, options)
    }
    file.isDiskFull = true
    put(store, "/new", 2)
    for (let second = 0; second < 100; second++) yield SECOND_MS
    const pauses = tries.slice(1).map((at, i) => at - tries[i]!)
    // Once it is at its longest, it stays there.
    expect(pauses.length).toBeGreaterThan(3)
    expect(pauses).toEqual(pauses.toSorted((a, b) => a - b))
    expect(pauses[0]).toBeLessThanOrEqual(2 * SECOND_MS)
    expect(pauses.at(-1)).toBeLessThanOrEqual(30 * SECOND_MS)
    file.isDiskFull = false
    for (let second = 0; second < 31; second++) yield SECOND_MS
    expect(saved(day, "/new")).toBe(2)
    // Nothing is left to try.
    tries = []
    const { flushes } = file
    for (let second = 0; second < 60; second++) yield SECOND_MS
    expect(file.flushes).toBe(flushes)
  })
})

test("a disk that was full is asked again soon after something was deleted", async () => {
  await liveDay(new LoopFile(), function* (day) {
    const { store, file } = day
    put(store, "/old", 1, 4)
    file.isDiskFull = true
    // Long enough for the pauses to have become long.
    for (let second = 0; second < 40; second++) yield SECOND_MS
    file.isDiskFull = false
    const { flushes } = file
    expect(store.unlink(ROOT_INO, "/old")).toBe(0)
    expect(put(store, "/new", 2)).toBeGreaterThan(0)
    yield 2 * QUIET_MS
    expect(file.flushes).toBeGreaterThan(flushes)
    expect(saved(day, "/new")).toBe(2)
  })
})
