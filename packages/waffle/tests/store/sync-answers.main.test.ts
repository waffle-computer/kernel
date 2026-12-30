/** What a program that syncs is told, and when. */
import { afterAll, expect, test } from "bun:test"
import { Head } from "../../kernel/tables/store.ts"
import { Errno } from "../../kernel/tables/files.ts"
import { chooseForFile } from "../kernel/scene.ts"
import { afterPowerCut, type Day, liveDay, LoopFile, synced } from "./disk-day.ts"
import { put, valueOf } from "./one-value.ts"

await chooseForFile(afterAll)

const isAnswered = ({ w }: Day, ticket: number): boolean =>
  Atomics.load(w, Head.SYNC_DONE) - ticket >= 0

/** Runs `work` once, in the middle of the next flush. */
function inNextFlush(file: LoopFile, work: () => void): void {
  const flush = file.flush.bind(file)
  file.flush = () => {
    file.flush = flush
    work()
    flush()
  }
}

test("a sync that comes during a flush is answered by the next one, which has what was written until then", async () => {
  await liveDay(new LoopFile(), function* (day) {
    const { store, file } = day
    const { flushes } = file
    let second = 0
    const early: boolean[] = []
    const look = (): void => void early.push(isAnswered(day, second))
    const comeLate = (): void => {
      expect(put(store, "/late", 2)).toBeGreaterThan(0)
      second = store.askSync()
      look()
      inNextFlush(file, look)
    }
    inNextFlush(file, comeLate)
    put(store, "/early", 1)
    expect(yield* synced(day)).toBe(0)
    expect(second).not.toBe(0)
    // Nothing has changed since. It is served together with the second.
    const third = store.askSync()
    expect(yield* synced(day, second)).toBe(0)
    expect(valueOf(afterPowerCut(file), "/late")).toBe(2)
    expect(yield* synced(day, third)).toBe(0)
    // In the first flush, and in its own.
    expect(early).toEqual([false, false])
    expect(file.flushes).toBe(flushes + 2)
  })
})

test("a sync that could not be saved says why, the contents stay, and the next one saves them", async () => {
  await liveDay(new LoopFile(), function* (day) {
    const { store, file } = day
    put(store, "/a", 1)
    expect(yield* synced(day)).toBe(0)
    file.isDiskFull = true
    expect(put(store, "/a", 2)).toBeGreaterThan(0)
    expect(yield* synced(day)).toBe(-Errno.NOSPC)
    expect(valueOf(store, "/a")).toBe(2)
    expect(valueOf(afterPowerCut(file), "/a")).toBe(1)
    // Nothing has changed since, and it is still not saved.
    expect(yield* synced(day)).toBe(-Errno.NOSPC)
    file.isDiskFull = false
    expect(yield* synced(day)).toBe(0)
    expect(valueOf(afterPowerCut(file), "/a")).toBe(2)
  })
})

test("a sync that failed tells everybody who waited for it, and nobody who asks after the repair", async () => {
  await liveDay(new LoopFile(), function* (day) {
    const { store, file } = day
    put(store, "/a", 1)
    file.isDiskFull = true
    const waiting = [store.askSync(), store.askSync()]
    for (const ticket of waiting) expect(yield* synced(day, ticket)).toBe(-Errno.NOSPC)
    file.isDiskFull = false
    expect(yield* synced(day)).toBe(0)
    expect(store.unlink("/a")).toBe(0)
    expect(yield* synced(day)).toBe(0)
    expect(valueOf(afterPowerCut(file), "/a")).toBe(-Errno.NOENT)
  })
})
