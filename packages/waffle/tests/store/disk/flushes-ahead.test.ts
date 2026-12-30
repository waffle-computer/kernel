/** The flushes that a tab makes before its first save, so that the save itself needs only one. */
import { afterAll, expect, test } from "bun:test"
import { letGo, tellSeen } from "../../../store/disk/disk-hold.ts"
import {
  FileState,
  Head,
  LOAD_NAMES,
  LoadField,
  LoadState,
  PAGE,
} from "../../../kernel/tables/store.ts"
import { ROOT_INO } from "../../../kernel/tables/files.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { APART } from "../../../store/disk/flushes.ts"
import { R, readRoots } from "../../../store/disk/root.ts"
import { afterPowerCut, type Day, liveDay, LoopFile, synced } from "../disk-day.ts"
import { put, valueOf } from "../one-value.ts"

await chooseForFile(afterAll)

/** A first save repeats the last commit, waits for as many flushes as can be missing, and then has its own. */
const ALL = 6
const MINUTE_MS = 60_000
/** Of a root record. */
const HALF = 64
/** Each read of a program that is busy comes so long after the one before. */
const BUSY_MS = 20

/** A volume that this many tabs have saved to. */
async function volume(tabs: number): Promise<LoopFile> {
  const file = new LoopFile()
  for (let i = 1; i <= tabs; i++)
    await liveDay(file, function* (day) {
      put(day.store, "/old", i)
      expect(yield* synced(day)).toBe(0)
    })
  return file
}
/** How many flushes there are until a program hears that its file is saved. */
function* firstSave(day: Day): Generator<number, number> {
  const { flushes } = day.file
  put(day.store, "/new", 9)
  expect(yield* synced(day)).toBe(0)
  return day.file.flushes - flushes
}

test.each([1, 2, 3])(
  "a first save has one flush in a volume that %i tabs have saved to",
  async (tabs) => {
    await liveDay(await volume(tabs), function* (day) {
      tellSeen(day.w)
      yield MINUTE_MS
      expect(day.file.flushes).toBeGreaterThanOrEqual(ALL - 1)
      expect(yield* firstSave(day)).toBe(1)
    })
  },
)
test("a tab that nobody looks at makes none ahead, and makes them once somebody does", async () => {
  await liveDay(await volume(2), function* (day) {
    const { flushes } = day.file
    yield MINUTE_MS
    // The last commit is repeated in any case.
    expect(day.file.flushes - flushes).toBeLessThanOrEqual(1)
    tellSeen(day.w)
    yield MINUTE_MS
    expect(yield* firstSave(day)).toBe(1)
  })
})
test("a first save that comes at once makes all of them itself", async () => {
  const file = await volume(2)
  const { flushes } = file
  await liveDay(file, function* (day) {
    tellSeen(day.w)
    yield* firstSave(day)
    expect(file.flushes - flushes).toBe(ALL)
  })
})
test("a save that comes in the middle of them only makes the rest", async () => {
  const file = await volume(2)
  const { flushes } = file
  await liveDay(file, function* (day) {
    const flush = file.flush.bind(file)
    // Each flush takes some time, and in the third one a program asks for a save.
    let ticket: number | undefined
    file.flush = () => {
      flush()
      day.spend(BUSY_MS)
      if (file.flushes - flushes !== 3) return
      put(day.store, "/new", 9)
      ticket = day.store.askSync()
    }
    tellSeen(day.w)
    // Count only through the save. Later idle time also flushes space set aside for deletions.
    for (let ms = 0; ticket === undefined && ms < MINUTE_MS; ms++) yield 1
    expect(ticket).toBeDefined()
    expect(yield* synced(day, ticket)).toBe(0)
    expect(file.flushes - flushes).toBe(ALL)
  })
})
test("they wait while a program reads from the disk, and a file that was given up gets none", async () => {
  await liveDay(await volume(2), function* (day) {
    const { w, file } = day
    tellSeen(w)
    const { flushes } = file
    for (let i = 0; i < 100; i++) {
      // Names that are not in memory come from the disk.
      w[Head.LOADS + LoadField.INODE] = ROOT_INO
      w[Head.LOADS + LoadField.FIRST] = LOAD_NAMES
      Atomics.store(w, Head.LOADS + LoadField.STATE, LoadState.ASKED)
      Atomics.add(w, Head.DISK_WAKE, 1)
      yield BUSY_MS
    }
    expect(file.flushes - flushes).toBeLessThanOrEqual(1)
    letGo(w)
    while (Atomics.load(w, Head.FILE_STATE) !== FileState.CLOSED) yield 1
    const given = file.flushes
    yield MINUTE_MS
    expect(file.flushes).toBe(given)
  })
})
test("when only one of two root records is whole, the first save makes all flushes itself", async () => {
  const file = await volume(3)
  const [, older] = readRoots(file)
  file.write(new Uint8Array(HALF), { at: (older![R.GENERATION]! & 1) * PAGE })
  file.flush()
  await liveDay(file, function* (day) {
    const { flushes } = file
    tellSeen(day.w)
    yield MINUTE_MS
    expect(file.flushes - flushes).toBeLessThanOrEqual(1)
    expect(yield* firstSave(day)).toBeGreaterThan(APART)
  })
  expect(valueOf(afterPowerCut(file), "/new")).toBe(9)
})
