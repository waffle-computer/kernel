/** What a program can and cannot do on a disk that has no room, as `docs/storage.md` says. */
import { expect, test } from "bun:test"
import { newStat, OpenFlag, PAGE, ROOT_INO, StoreErrno as Errno } from "../kernel/core.ts"
import type { SharedStore } from "../kernel/core.ts"
import { afterPowerCut, type Day, liveDay, LoopFile, put, synced, valueOf } from "./disk-day.ts"

/** 5 ns and 7 ns since 1970, two words each. */
const GIVEN_TIMES = [5, 0, 7, 0]
const sizeOf = (store: SharedStore, path: string): number => {
  const stat = newStat()
  const errno = store.stat(ROOT_INO, path, true, stat)
  return errno < 0 ? errno : stat.size
}
/** One file is saved, one is not, and the disk has said that it has no more room. */
function* fullDisk(day: Day): Generator<number, void> {
  const { store, file } = day
  put(store, "/saved", 1, 2)
  expect(yield* synced(day)).toBe(0)
  put(store, "/unsaved", 2, 2)
  file.isDiskFull = true
  expect(yield* synced(day)).toBe(-Errno.NOSPC)
}
/** The disk Worker looks again before a call is refused. */
const withOpen = (store: SharedStore, path: string, work: (handle: number) => void): void => {
  const handle = store.open(ROOT_INO, path, OpenFlag.WRITE | OpenFlag.READ, 0)
  expect(handle).toBeGreaterThan(0)
  work(handle)
  store.close(handle)
}

test("whatever adds something is refused, and leaves everything as it was", async () => {
  await liveDay(new LoopFile(), function* (day) {
    const { store } = day
    yield* fullDisk(day)
    withOpen(store, "/saved", (handle) => {
      expect(store.write(handle, new Uint8Array(PAGE).fill(9), 2 * PAGE)).toBe(-Errno.NOSPC)
      expect(store.write(handle, new Uint8Array(1).fill(9), 0)).toBe(-Errno.NOSPC)
      expect(store.truncate(handle, 3 * PAGE)).toBe(-Errno.NOSPC)
    })
    expect(put(store, "/new", 3)).toBe(-Errno.NOSPC)
    expect(store.mkdir(ROOT_INO, "/dir", 0o755)).toBe(-Errno.NOSPC)
    expect(store.symlink("saved", ROOT_INO, "/link")).toBe(-Errno.NOSPC)
    expect(sizeOf(store, "/saved")).toBe(2 * PAGE)
    expect(valueOf(store, "/saved")).toBe(1)
    expect(valueOf(store, "/unsaved")).toBe(2)
    for (const path of ["/new", "/dir", "/link"]) expect(sizeOf(store, path)).toBe(-Errno.NOENT)
  })
})

test("whatever takes nothing goes on, and is saved together with the rest when there is room", async () => {
  await liveDay(new LoopFile(), function* (day) {
    const { store, file } = day
    put(store, "/old", 4, 2)
    yield* fullDisk(day)
    expect(store.chmod(ROOT_INO, "/saved", 0o600)).toBe(0)
    expect(store.rename(ROOT_INO, "/saved", ROOT_INO, "/moved")).toBe(0)
    expect(store.unlink(ROOT_INO, "/old")).toBe(0)
    withOpen(store, "/unsaved", (handle) => {
      expect(store.truncate(handle, PAGE)).toBe(0)
      expect(store.utimes(handle, 5n, 7n)).toBe(0)
    })
    expect(yield* synced(day)).toBe(-Errno.NOSPC)
    file.isDiskFull = false
    expect(yield* synced(day)).toBe(0)
    const found = afterPowerCut(file)
    const stat = newStat()
    expect(found.stat(ROOT_INO, "/moved", true, stat)).toBe(0)
    expect(stat.mode & 0o777).toBe(0o600)
    expect(valueOf(found, "/moved")).toBe(1)
    expect(found.stat(ROOT_INO, "/unsaved", true, stat)).toBe(0)
    expect(stat.size).toBe(PAGE)
    expect(Array.from(stat.times.subarray(0, GIVEN_TIMES.length))).toEqual(GIVEN_TIMES)
    expect(valueOf(found, "/unsaved")).toBe(2)
    for (const path of ["/saved", "/old"]) expect(sizeOf(found, path)).toBe(-Errno.NOENT)
  })
})

test("a file that is deleted before it was saved is not written any more", async () => {
  for (const isDeleted of [false, true])
    await liveDay(new LoopFile(), function* (day) {
      const { store, file } = day
      yield* fullDisk(day)
      if (isDeleted) expect(store.unlink(ROOT_INO, "/unsaved")).toBe(0)
      file.isDiskFull = false
      const written: number[] = []
      const write = file.write.bind(file)
      file.write = (from, options) => {
        written.push(from.length)
        return write(from, options)
      }
      expect(yield* synced(day)).toBe(0)
      expect(sizeOf(afterPowerCut(file), "/unsaved")).toBe(isDeleted ? -Errno.NOENT : 2 * PAGE)
      // Its contents are one write of both pages.
      expect(written.includes(2 * PAGE)).toBe(!isDeleted)
    })
})
