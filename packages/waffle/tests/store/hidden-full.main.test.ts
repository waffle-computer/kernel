/** A tab that is hidden while the disk has no room for what its programs wrote. */
import { expect, test } from "bun:test"
import { FileState, StoreErrno as Errno } from "../kernel/core.ts"
import { fileState, letGo, takeBack } from "../../store/disk/disk-hold.ts"
import {
  afterPowerCut,
  type Day,
  liveDay,
  LockNews,
  LoopFile,
  put,
  synced,
  valueOf,
} from "./disk-day.ts"

const SECOND_MS = 1000
/** Longer than the longest pause between two tries. */
const LONG_S = 65

/** Seconds until the file is closed, or `LONG_S` when it never is. */
function* untilClosed({ w }: Day): Generator<number, number> {
  for (let second = 0; second < LONG_S; second++) {
    if (fileState(w) === FileState.CLOSED) return second
    yield SECOND_MS
  }
  return LONG_S
}

test("a hidden tab gives its file up when all is saved", async () => {
  await liveDay(new LoopFile(), function* (day) {
    const { store, w, file, locks } = day
    put(store, "/a", 1)
    letGo(w)
    expect(yield* untilClosed(day)).toBeLessThan(2)
    expect(locks).toEqual([LockNews.GIVEN])
    expect(valueOf(afterPowerCut(file), "/a")).toBe(1)
  })
})

/** It gives the file and the lock away, so another tab can write, and then these writes are lost. */
test.failing(
  "a hidden tab on a full disk keeps the volume until its writes are saved, however many tries that takes",
  async () => {
    await liveDay(new LoopFile(), function* (day) {
      const { store, w, file, locks } = day
      put(store, "/a", 1)
      expect(yield* synced(day)).toBe(0)
      file.isDiskFull = true
      put(store, "/a", 2)
      letGo(w)
      expect(yield* untilClosed(day)).toBe(LONG_S)
      expect(locks).toEqual([])
      expect(valueOf(store, "/a")).toBe(2)
      file.isDiskFull = false
      expect(yield* untilClosed(day)).toBeLessThan(LONG_S)
      expect(locks).toEqual([LockNews.GIVEN])
      expect(valueOf(afterPowerCut(file), "/a")).toBe(2)
    })
  },
)

test("a tab that is seen again on a full disk still has its writes, and saves them when there is room", async () => {
  await liveDay(new LoopFile(), function* (day) {
    const { store, w, file } = day
    file.isDiskFull = true
    put(store, "/a", 1)
    letGo(w)
    yield* untilClosed(day)
    takeBack(w)
    yield SECOND_MS
    expect(fileState(w)).toBe(FileState.OPEN)
    expect(valueOf(store, "/a")).toBe(1)
    expect(yield* synced(day)).toBe(-Errno.NOSPC)
    file.isDiskFull = false
    expect(yield* synced(day)).toBe(0)
    expect(valueOf(afterPowerCut(file), "/a")).toBe(1)
  })
})
