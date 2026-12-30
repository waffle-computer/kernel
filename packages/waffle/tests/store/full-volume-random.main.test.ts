/** Programs that go on while the disk refuses their changes, takes some, and refuses again. */
import { afterAll, expect, test } from "bun:test"
import { check } from "../kernel/audit/store.ts"
import { checkDisk } from "../kernel/audit/disk.ts"
import { OpenFlag, Errno } from "../../kernel/tables/files.ts"
import { PAGE } from "../../kernel/tables/store.ts"
import { chooseForFile } from "../kernel/scene.ts"
import { MemoryFile } from "./memory-file.ts"
import { mounted, type Sizes } from "./mounted.ts"
import { put, sizeOf, valueOf } from "./one-value.ts"
import type { Programs } from "./programs.ts"

await chooseForFile(afterAll)

const SIZES: Sizes = { inodes: 256, pages: 256 }
/** What a new page finds when the power fails now, and nothing is kept that was not flushed. */
const afterPowerCut = (file: MemoryFile): Programs =>
  mounted(
    file.crashed(() => false),
    SIZES,
  ).store
const STEPS = 400
const NAMES = 12
/** All files are of one size, so that no write leaves a rest of the one before. */
const PAGES = 4
const EVERY_SYNC = 7
const EVERY_TURN = 25
const ROUNDS = 60
/** A file gets shorter by so many bytes in each round. */
const CUT = 100

/** Numbers from 0 up to `below`, the same ones for a seed. */
function numbers(seed: number): (below: number) => number {
  let state = seed
  return (below) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor((state / 2 ** 32) * below)
  }
}

test.each([1, 2, 3, 4, 5, 6])(
  "random changes around refused saves all reach the disk, and a refused one changes nothing: seed %d",
  (seed) => {
    const next = numbers(seed)
    const file = new MemoryFile()
    const { store, disk } = mounted(file, SIZES)
    /** What programs were told. */
    const told = new Map<string, number>()
    const name = (): string => `/f${next(NAMES)}`
    let refused = 0
    const changes = [
      () => {
        const [path, value] = [name(), 1 + next(200)]
        const wrote = put(store, path, value, PAGES)
        if (wrote >= 0) {
          expect(wrote).toBe(PAGES * PAGE)
          told.set(path, value)
          return
        }
        refused++
        // The file may be there already, without contents.
        if (!told.has(path)) store.unlink(path)
      },
      () => {
        const path = name()
        expect(store.unlink(path)).toBe(told.delete(path) ? 0 : -Errno.NOENT)
      },
      () => {
        const [from, to] = [name(), name()]
        const value = told.get(from)
        const errno = store.rename(from, to)
        expect(errno).toBe(value === undefined ? -Errno.NOENT : 0)
        if (value === undefined || from === to) return
        told.delete(from)
        told.set(to, value)
      },
    ]
    const expectTold = (each: Programs): void => {
      for (let i = 0; i < NAMES; i++)
        expect(valueOf(each, `/f${i}`)).toBe(told.get(`/f${i}`) ?? -Errno.NOENT)
    }
    const syncs = (): void => {
      const errno = store.sync()
      // Also on a full disk, when nothing had to be saved.
      if (errno === 0) return expectTold(afterPowerCut(file))
      expect(errno).toBe(-Errno.NOSPC)
      expect(file.isDiskFull).toBe(true)
    }
    for (let step = 1; step <= STEPS; step++) {
      if (step % EVERY_TURN === 0) file.isDiskFull = !file.isDiskFull
      changes[next(changes.length)]!()
      if (step % EVERY_SYNC === 0) syncs()
    }
    expect(refused).toBeGreaterThan(0)
    file.isDiskFull = false
    syncs()
    expectTold(store)
    expect(check(store)).toEqual([])
    expect(checkDisk(store, disk)).toEqual([])
  },
)

function shorten(store: Programs, path: string, size: number): void {
  const handle = store.open(path, OpenFlag.WRITE, 0)
  expect(store.truncate(handle, size)).toBe(0)
  store.close(handle)
}

test("files that are deleted before they were saved leave nothing on the disk, and refused saves take none of it", () => {
  const file = new MemoryFile()
  const { store, disk } = mounted(file, SIZES)
  expect(put(store, "/open", 1)).toBe(PAGE)
  expect(store.sync()).toBe(0)
  const handle = store.open("/open", OpenFlag.READ, 0)
  file.isDiskFull = true
  const names = Array.from({ length: 20 }, (_, i) => `/f${i}`)
  const made = names.filter((path) => put(store, path, 2, 2) > 0)
  expect(made.length).toBeGreaterThan(0)
  const before = disk.space.contents
  // Refused saves, renames and shorter files take no more of the disk, however often they come.
  for (let round = 0; round < ROUNDS; round++) {
    expect(store.sync()).toBe(-Errno.NOSPC)
    expect(store.rename(made[0]!, "/other")).toBe(0)
    shorten(store, "/other", 2 * PAGE - (round + 1) * CUT)
    expect(store.rename("/other", made[0]!)).toBe(0)
  }
  expect(disk.space.contents).toBeLessThanOrEqual(before)
  for (const path of made.slice(1)) expect(store.unlink(path)).toBe(0)
  file.isDiskFull = false
  expect(store.sync()).toBe(0)
  const found = afterPowerCut(file)
  expect(valueOf(found, made[0]!)).toBe(2)
  expect(sizeOf(found, made[0]!)).toBe(2 * PAGE - ROUNDS * CUT)
  for (const path of made.slice(1)) expect(valueOf(found, path)).toBe(-Errno.NOENT)
  store.close(handle)
})
