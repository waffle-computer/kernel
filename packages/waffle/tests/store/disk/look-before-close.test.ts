/** A page that is hidden or left gives its file up. Right before the file is closed, its disk Worker looks whether the site was cleared. */
import { expect, test } from "bun:test"
import { FileState } from "../../kernel/core.ts"
import { fileState, isLetGo, letGo, takeBack } from "../../../store/disk/disk-hold.ts"
import { type SignBook, SiteSign } from "../../../store/disk/site-sign.ts"
import { afterPowerCut, type Day, liveDay, LoopFile, put, synced, valueOf } from "../disk-day.ts"
import { oldSign } from "./played-databases.ts"

const VALUE = 7
const LATER = 8
/** In the disk Worker's own time, which costs nothing. */
const MOST_MS = 10_000
const NEVER = new Promise<never>(() => {})
const SIGN = oldSign("first")

/** `reads` is what the browser says when it is asked for the site's sign once more. */
class SignedFile extends LoopFile {
  closes = 0
  private readonly sign: SiteSign
  constructor(reads: SignBook["read"]) {
    super()
    const book: SignBook = { read: reads, close: () => {} }
    // After a clear there is no database any more.
    this.sign = new SiteSign(async () => undefined, { book, sign: SIGN })
  }
  isSiteCleared(): Promise<boolean> {
    return this.sign.isCleared()
  }
  override close(): void {
    this.closes++
    super.close()
  }
}
function* until(isSo: () => boolean): Generator<number, void> {
  for (let ms = 0; !isSo(); ms++) {
    if (ms > MOST_MS) throw new Error("the disk Worker never gets there")
    yield 1
  }
}
/** Something is saved for the last time, and then the disk Worker is done with the file, or with everything. */
function* givenUp({ store, w }: Day): Generator<number, void> {
  put(store, "/a", VALUE)
  letGo(w)
  yield* until(() => fileState(w) === FileState.CLOSED)
}

test("after a clear the file is not closed, the lock stays, and the mount is over", async () => {
  const file = new SignedFile(() => Promise.reject(new Error("the connection has ended")))
  let day: Day | undefined
  const living = liveDay(file, function* (its) {
    day = its
    yield* givenUp(its)
  })
  await expect(living).rejects.toThrow("cleared")
  expect([fileState(day!.w), file.closes, day!.locks]).toEqual([FileState.CLEARED, 0, []])
})

test("a browser that says nothing, as WebKit to a page that is left, keeps neither that page nor the file", async () => {
  let atQuestion: unknown[] = []
  let day: Day | undefined
  const file: SignedFile = new SignedFile(() => {
    // The page waits only until the file is closing, and everything is on the disk by then.
    atQuestion = [fileState(day!.w), valueOf(afterPowerCut(file), "/a"), file.closes]
    return NEVER
  })
  await liveDay(file, function* (its) {
    day = its
    yield* givenUp(its)
    expect([file.closes, its.locks]).toEqual([1, ["given"]])
  })
  expect(atQuestion).toEqual([FileState.CLOSING, VALUE, 0])
})

test("a page that wants its file back during that look keeps it, and goes on", async () => {
  let day: Day | undefined
  const file = new SignedFile(async () => {
    takeBack(day!.w)
    return SIGN
  })
  await liveDay(file, function* (its) {
    day = its
    const { store, w, locks } = its
    put(store, "/a", VALUE)
    letGo(w)
    yield* until(() => !isLetGo(w) && fileState(w) === FileState.OPEN)
    put(store, "/b", LATER)
    expect(yield* synced(its)).toBe(0)
    expect([file.closes, locks]).toEqual([0, []])
  })
  expect(valueOf(afterPowerCut(file), "/b")).toBe(LATER)
})
