/** A call of the page on files that only the disk has: how often it asks and looks, whenever the disk answers. */
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { LockTaken } from "../../../kernel/tables/lock.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { newStat } from "../../../kernel/tables/files.ts"
import { Errno } from "../../../kernel/tables/layout.ts"
import { Head, LoadField, LoadState } from "../../../kernel/tables/store.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import { NearDisk } from "../late/near-disk.ts"
import { LockKeeper } from "../lock-keeper.ts"
import { chooseForFile } from "../scene.ts"
import { memoryFor } from "./api/memory.ts"
import { pageTables } from "./page-store.ts"

await chooseForFile(afterAll)
const AT = kernelLayout({ pages: 512, processes: 32 })
const FOLDER = "/a/b"
const PATH = `${FOLDER}/file`
const BYTES = new Uint8Array(3)
/** No program runs here, so nobody else has this number. */
const KEEPER = 0
/** What the page waits at most for the disk, twice as long each time, up to the last one. */
const PAUSES_MS = [1, 2, 4, 8, 16, 16] as const
/** An answer that is there already takes no wait, only the next turn of the page. This is the timer in case the message for that is lost. */
const TURN_MS = 50

afterEach(() => mock.restore())

/** A page on a volume that has `PATH`, and nothing of it is in memory. The disk answers only when the test says so. */
function coldPage() {
  const tables = memoryFor(AT)
  const near = new NearDisk(tables.memory, AT, false, new MemoryFile())
  near.end()
  const { page, files, beside } = pageTables(AT, tables)
  const { inRust } = files
  if (!inRust) throw new Error("the page has no files in Rust")
  beside.root.mkdir(FOLDER)
  beside.root.put(PATH, BYTES)
  near.forget()
  const { w } = files
  /** Where the question is that the page waits with, or `undefined`. */
  const asked = (): number | undefined => {
    for (let row: number = Head.LOADS; row < AT.undo; row += LoadField.WORDS)
      if (w[row + LoadField.STATE] === LoadState.ASKED) return row
    return undefined
  }
  /** What it asks for. */
  const question = (): string | undefined => {
    const row = asked()
    if (row === undefined) return undefined
    const { INODE, FIRST, COUNT } = LoadField
    return [INODE, FIRST, COUNT].map((field) => w[row + field]).join()
  }
  /** The disk says that it can't bring that. */
  const refuse = (): void => {
    const row = asked()
    if (row === undefined) throw new Error("nobody has asked the disk")
    w[row + LoadField.ERRNO] = -Errno.IO
    w[row + LoadField.STATE] = LoadState.DONE
  }
  const stat = newStat()
  /** 0, `BLOCK` or a negative errno, and never the -0 that is made from an errno of 0. */
  const look = (): number => 0 + inRust.sure(inRust.stat(PATH, false, stat))
  const lock = new LockKeeper(page, KEEPER)
  return { files, inRust, near, stat, look, question, refuse, w, lock }
}
type ColdPage = ReturnType<typeof coldPage>

/** Counts what the page does in one call, and runs `meanwhile` after each look that found something missing. */
function watched({ look, question, w }: ColdPage, meanwhile: (looks: number) => void) {
  const seen = { looks: 0, taken: 0, asked: new Array<string>(), sleptMs: new Array<number>() }
  const { calls } = spyOn(globalThis, "setTimeout").mock
  let isForDisk = false
  let known = calls.length
  /** What the page has slept since the last look. After one that found the lock taken, that is up to the lock. */
  const noteSleep = (): void => {
    const slept = calls.slice(known).map(([, ms]) => ms ?? 0)
    if (isForDisk) seen.sleptMs.push(...slept)
    known = calls.length
    isForDisk = false
  }
  const step = (): number => {
    noteSleep()
    const woken = w[Head.DISK_WAKE]
    seen.looks++
    let result: number
    try {
      result = look()
    } catch (error) {
      if (error instanceof LockTaken) seen.taken++
      throw error
    }
    if (result !== BLOCK) return result
    isForDisk = true
    const asked = question()
    if (asked === undefined) throw new Error("the page would wait, and has asked for nothing")
    expect(w[Head.DISK_WAKE]).not.toBe(woken)
    if (seen.asked.at(-1) !== asked) seen.asked.push(asked)
    meanwhile(seen.looks)
    return result
  }
  return { seen, step }
}
/** The file was found, and the disk was asked once for each thing on the way to it. */
function expectFound({ stat, question, inRust }: ColdPage, asked: readonly string[]): void {
  expect(stat.size).toBe(BYTES.length)
  expect(asked.length).toBeGreaterThan(1)
  expect(asked).toEqual(Array.from(new Set(asked)))
  expect(question()).toBeUndefined()
  expect(inRust.asked).toBe(0)
}

test("a disk that answers before the page sleeps is asked once for each thing", async () => {
  const page = coldPage()
  const { seen, step } = watched(page, () => expect(page.near.disk.serveLoads()).toBe(true))
  expect(await page.files.patient(step)).toBe(0)
  expectFound(page, seen.asked)
  // One look for each answer, and the one that finds the file.
  expect(seen.looks).toBe(seen.asked.length + 1)
  expect(seen.sleptMs).toEqual(seen.asked.map(() => TURN_MS))
  // Now all of it is in memory.
  const again = watched(page, () => {})
  expect(await page.files.patient(again.step)).toBe(0)
  expect(again.seen).toEqual({ looks: 1, taken: 0, asked: [], sleptMs: [] })
})

test("the page asks a slow disk once, looks ever less often, and soon again after an answer", async () => {
  const page = coldPage()
  const { seen, step } = watched(page, (looks) => {
    // It is slow with the first question, and once more with the second one.
    if (looks <= PAUSES_MS.length || looks === PAUSES_MS.length + 2) return
    expect(page.near.disk.serveLoads()).toBe(true)
  })
  expect(await page.files.patient(step)).toBe(0)
  expectFound(page, seen.asked)
  const answers = seen.asked.map(() => TURN_MS)
  expect(seen.looks).toBe(PAUSES_MS.length + 1 + answers.length + 1)
  const [shortest] = PAUSES_MS
  expect(seen.sleptMs).toEqual([...PAUSES_MS, TURN_MS, shortest].concat(answers.slice(1)))
})

test("a page that finds the lock taken after an answer looks again, and asks for nothing twice", async () => {
  const TRIES = 3
  const page = coldPage()
  const { files, near, lock } = page
  const { seen, step } = watched(page, (looks) => {
    expect(near.disk.serveLoads()).toBe(true)
    if (looks === 1) lock.take()
  })
  const result = await files.patient(() => {
    try {
      return step()
    } catch (error) {
      if (seen.taken === TRIES) lock.drop()
      throw error
    }
  })
  expect(result).toBe(0)
  expectFound(page, seen.asked)
  expect(seen.taken).toBe(TRIES)
  expect(seen.looks).toBe(seen.asked.length + TRIES + 1)
  // The tries for the lock are no waits for the disk.
  expect(seen.sleptMs).toEqual(seen.asked.map(() => TURN_MS))
})

test("what the disk refuses a call that gave up is not the answer of the next one", async () => {
  const page = coldPage()
  const { files, look, near, question, refuse } = page
  const GAVE_UP = 1
  const first = await files.patient(() => {
    expect(look()).toBe(BLOCK)
    expect(question()).toBeDefined()
    refuse()
    return GAVE_UP
  })
  expect(first).toBe(GAVE_UP)
  const { seen, step } = watched(page, () => expect(near.disk.serveLoads()).toBe(true))
  expect(await files.patient(step)).toBe(0)
  expectFound(page, seen.asked)
})
