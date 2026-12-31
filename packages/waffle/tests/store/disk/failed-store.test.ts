/** What programs hear of a store whose disk has failed in a flush. */
import { afterAll, expect, test } from "bun:test"
import { failForGood } from "../../kernel/core.ts"
import { FileState, Head } from "../../../kernel/tables/store.ts"
import { OpenFlag, Errno as StoreErrno } from "../../../kernel/tables/files.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { doubtFile, fileState, letGo, takeBack } from "../../../store/disk/disk-hold.ts"
import { Failed } from "../../../store/disk/head-values.ts"
import { type Day, LoopFile, liveDay, liveDayOf, SIZES, synced } from "../disk-day.ts"
import { FailingFile, Unflushed } from "../failing-file.ts"
import { mounted } from "../mounted.ts"
import { put } from "../one-value.ts"

await chooseForFile(afterAll)

test("a program that adds a file hears at once that it can't, and asks for no save, because a hidden page answers none", () => {
  const file = new FailingFile()
  const { store } = mounted(file, { inodes: 64, pages: 64 })
  const add = (path: string): number => store.open(path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  store.close(add("/first"))
  expect(store.sync()).toBe(0)
  store.close(add("/last"))
  file.failSoon(Unflushed.GONE)
  expect(store.sync()).toBe(-StoreErrno.IO)
  const asked = store.w[Head.SYNC_WANT]
  expect(add("/late")).toBe(-StoreErrno.IO)
  expect(store.w[Head.SYNC_WANT]).toBe(asked)
})

/** In the disk Worker's own time, which costs nothing. */
const MOST_MS = 10_000
/** In real time, a millisecond and more for each. */
const MOST_LOOKS = 2000

/** Its device fails in the next flush once `duringFailure` is there, which runs in the middle of that. */
class LastFlush extends LoopFile {
  duringFailure: (() => void) | undefined
  override flush(): void {
    if (!this.duringFailure) return super.flush()
    this.duringFailure()
    throw new DOMException("the device fails", "UnknownError")
  }
}
/** Until it is so, or for as long as nobody would wait. */
function* until(isSo: () => boolean): Generator<number, void> {
  for (let ms = 0; ms < MOST_MS && !isSo(); ms++) yield 1
}
/** The page is hidden, and the last save before its file is closed fails. */
function* failsAtTheEnd(day: Day, file: LastFlush, during: () => void): Generator<number, void> {
  const { store, w } = day
  put(store, "/first", 1)
  expect(yield* synced(day)).toBe(0)
  put(store, "/last", 1)
  file.duringFailure = during
  letGo(w)
  yield* until(() => fileState(w) === FileState.CLOSED)
  expect([fileState(w), Atomics.load(w, Head.FAILED) !== 0]).toEqual([FileState.CLOSED, true])
}
const isAnswered = ({ w }: Day, ticket: number): boolean =>
  Atomics.load(w, Head.SYNC_DONE) - ticket >= 0
/** What a sync answers, or `undefined` when nobody does. */
function* answered(day: Day, ticket: number): Generator<number, number | undefined> {
  yield* until(() => isAnswered(day, ticket))
  return isAnswered(day, ticket) ? day.store.waitSync(ticket) : undefined
}
/** The same while the disk Worker waits for the browser, and its clock stands still. */
async function answeredInLine(day: Day, ticket: number): Promise<number | undefined> {
  for (let time = 0; time < MOST_LOOKS; time++) {
    if (isAnswered(day, ticket)) return day.store.waitSync(ticket)
    await Bun.sleep(1)
  }
  return undefined
}

test("programs in a hidden page hear it too when they sync during the last save, and when they have changed something after it", async () => {
  const file = new LastFlush()
  const heard: (number | undefined)[] = []
  await liveDay(file, function* (day) {
    const { store, w } = day
    let during = 0
    yield* failsAtTheEnd(day, file, () => (during = store.askSync()))
    heard.push(yield* answered(day, during))
    expect(store.chmod("/first", 0o600)).toBe(0)
    heard.push(yield* answered(day, store.askSync()))
    expect(fileState(w)).toBe(FileState.CLOSED)
  })
  expect(heard).toEqual([-StoreErrno.IO, -StoreErrno.IO])
})

test("programs in a page that somebody looks at again hear it while another tab has the volume", async () => {
  const file = new LastFlush()
  const heard: (number | undefined)[] = []
  const states: FileState[] = []
  const asked: { readonly day: Day; readonly ticket: number }[] = []
  const program = function* (day: Day): Generator<number, void> {
    const { store, w } = day
    yield* failsAtTheEnd(day, file, () => {})
    expect(store.chmod("/first", 0o600)).toBe(0)
    // The disk Worker hears of both at once.
    asked.push({ day, ticket: store.askSync() })
    takeBack(w)
    yield* until(() => fileState(w) === FileState.OPEN)
    states.push(fileState(w))
  }
  // The other tab keeps the lock until these have an answer.
  await liveDay(file, program, async () => {
    for (const { day, ticket } of asked) {
      heard.push(await answeredInLine(day, ticket))
      heard.push(await answeredInLine(day, day.store.askSync()))
      states.push(fileState(day.w))
    }
  })
  expect(heard).toEqual([-StoreErrno.IO, -StoreErrno.IO])
  expect(states).toEqual([FileState.RETURNING, FileState.OPEN])
})

/** So many answers without a turn of the event loop in between mean that it never gets one. */
const MOST_ANSWERS = 10_000
/** From `begin` on, a program syncs again as soon as it hears how its last sync went, until the browser has said something. */
function syncsAgain(file: LoopFile) {
  const { store, disk } = mounted(file, SIZES)
  const browser = { hasSpoken: false }
  let answers = 0
  let hasBegun = false
  disk.onAnswered = () => {
    if (!hasBegun || browser.hasSpoken || ++answers >= MOST_ANSWERS) return
    store.askSync()
  }
  const begin = (): void => {
    hasBegun = true
    store.askSync()
  }
  return { store, disk, browser, begin, answers: () => answers }
}

test("a page that somebody looks at again gets its volume back, although a program syncs again after each error", async () => {
  const file = new LastFlush()
  const { store, disk, browser, begin, answers } = syncsAgain(file)
  const program = function* (day: Day): Generator<number, void> {
    const { w } = day
    yield* failsAtTheEnd(day, file, () => {})
    begin()
    takeBack(w)
    yield* until(() => fileState(w) === FileState.OPEN)
    expect(fileState(w)).toBe(FileState.OPEN)
  }
  // The other tab gives the lock back at once, but the disk Worker can only hear of it in a turn of its event loop.
  await liveDayOf({ store, disk }, file, program, async () => {
    await Bun.sleep(1)
    browser.hasSpoken = true
  })
  expect(answers()).toBeGreaterThan(0)
  expect(answers()).toBeLessThan(MOST_ANSWERS)
})

/** The browser may still have something to say about a clear of the site's data. */
class LookingFile extends LastFlush {
  looking: Promise<void> | undefined
}
test("the disk Worker of a hidden page hears the browser, although a program syncs again after each error", async () => {
  const file = new LookingFile()
  const { store, disk, browser, begin, answers } = syncsAgain(file)
  await liveDayOf({ store, disk }, file, function* (day) {
    yield* failsAtTheEnd(day, file, () => {})
    file.looking = Bun.sleep(1).then(() => {
      browser.hasSpoken = true
      file.looking = undefined
    })
    begin()
    yield* until(() => browser.hasSpoken)
    expect(fileState(day.w)).toBe(FileState.CLOSED)
  })
  expect(browser.hasSpoken).toBe(true)
  expect(answers()).toBeGreaterThan(0)
  expect(answers()).toBeLessThan(MOST_ANSWERS)
})

/** It counts how often the browser is asked if the site's data is still there. */
class AskedFile extends LoopFile {
  asked = 0
  override async isSiteKept(): Promise<boolean> {
    this.asked++
    return super.isSiteKept()
  }
}
test("programs that sync together in a hidden page whose store has failed for good hear it once, and a doubt about the file tells them nothing more", async () => {
  const file = new AskedFile()
  const { store, disk } = mounted(file, SIZES)
  let answers = 0
  disk.onAnswered = () => void answers++
  const heard: (number | undefined)[] = []
  await liveDayOf({ store, disk }, file, function* (day) {
    const { w } = day
    put(store, "/last", 1)
    failForGood(w)
    letGo(w)
    yield* until(() => fileState(w) === FileState.CLOSED)
    expect([fileState(w), Atomics.load(w, Head.FAILED)]).toEqual([FileState.CLOSED, Failed.YES])
    const [before, asked] = [answers, file.asked]
    for (const ticket of [store.askSync(), store.askSync(), store.askSync()])
      heard.push(yield* answered(day, ticket))
    expect(answers).toBe(before + 1)

    doubtFile(w)
    yield* until(() => Atomics.load(w, Head.DOUBTS_SETTLED) === Atomics.load(w, Head.FILE_DOUBTS))
    expect(Atomics.load(w, Head.DOUBTS_SETTLED)).toBe(Atomics.load(w, Head.FILE_DOUBTS))
    expect([file.asked, answers]).toEqual([asked + 1, before + 1])

    heard.push(yield* answered(day, store.askSync()))
    expect([fileState(w), answers]).toEqual([FileState.CLOSED, before + 2])
  })
  expect(heard).toEqual(Array.from({ length: 4 }, () => -StoreErrno.IO))
})
