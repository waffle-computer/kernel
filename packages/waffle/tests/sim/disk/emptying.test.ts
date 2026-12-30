/**
 * One program fills a long file whose contents are elsewhere, and another one empties it. Both go in steps. Whoever looks
 * in between may see the file as it was before, a part of it from the start on, or an empty one, but never a hole.
 */
import { expect, test } from "bun:test"
import { BLOCK as WAIT } from "../../../kernel/abi/calls.ts"
import { check } from "../../kernel/audit/store.ts"
import { Files, newMemory, formatFiles } from "../../kernel/core.ts"
import { BYTES, LONGEST, PAGES, PATH, SOURCE, testEmptying, type World } from "./emptying.ts"
import { SteppedFiles } from "./stepped-files.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { STEP_PAGES, Durable } from "../../../kernel/tables/store.ts"
import { newStat, OpenFlag, ROOT_INO } from "../../../kernel/tables/files.ts"

const at = kernelLayout({ processes: 32, pipes: 16, blocks: 32, rows: 64, pages: 2048 })
const Row = { EMPTIES: 2, FILLS: 3, LOOKS: 4 } as const

/** Fills the file with as many steps as it may, and then waits, as when the disk has to make room. */
class Filler extends Files {
  private budget = Infinity
  override withRoom<A, B, C, Z>(
    ino: number,
    change: (a: A, b: B, c: C, d: Z) => number,
    a: A,
    b?: B,
    c?: C,
    d?: Z,
  ): number {
    const step = (...call: [A, B, C, Z]): number =>
      this.budget-- > 0 ? change.apply(this, call) : WAIT
    return super.withRoom(ino, step, a, b, c, d)
  }
  /** One that opens the file looks what it needs each time, and goes on where it was. */
  goOn(row: number, steps: number): void {
    this.budget = steps
    while (this.budget > 0 && this.isElsewhere(row)) {
      const result = this.fillContents(row, SOURCE, BYTES)
      if (result === WAIT) break
      expect(result).toBe(0)
    }
    this.budget = Infinity
  }
}

/** The file has had `there` steps of its contents before, from somebody who ended. */
function world(there: number): World {
  const memory = newMemory(at)
  formatFiles(memory, at, Durable.NO)
  const looks = new Files(memory, at, Row.LOOKS)
  expect(looks.pend(PATH, SOURCE, BYTES.length)).toBe(0)
  const found = newStat()
  const stat = (): void => expect(looks.stat(ROOT_INO, PATH, true, found)).toBe(0)
  stat()
  const { row } = found
  const before = new Filler(memory, at, Row.FILLS)
  before.goOn(row, there)
  const empties = new SteppedFiles(memory, at, Row.EMPTIES)
  const fills = new Filler(memory, at, Row.FILLS)
  return {
    empties: {
      set afterStep(step: () => void) {
        empties.afterStep = step
      },
      empty: () => empty(empties),
      shorten: (size) => shorten(empties, row, size),
    },
    fill: (steps) => fills.goOn(row, steps),
    shorten: (size) => shorten(fills, row, size),
    look: () => {
      stat()
      if (found.aux !== 0) {
        expect(found.size).toBe(BYTES.length)
        return undefined
      }
      const handle = looks.open(ROOT_INO, PATH, OpenFlag.READ, 0)
      const bytes = new Uint8Array(found.size)
      for (let n = 0; n < bytes.length;) n += looks.read(handle, bytes.subarray(n), n)
      looks.close(handle)
      expect(check(looks)).toEqual([])
      return bytes
    },
  }
}
testEmptying(world)

/** As the kernel shortens a file by its path: first its contents come, unless nothing will be left of them. */
function shorten(files: Files, row: number, size: number): void {
  const handle = files.open(ROOT_INO, PATH, OpenFlag.WRITE, 0)
  if (files.isElsewhere(row) && size > 0) expect(files.fillContents(row, SOURCE, BYTES)).toBe(0)
  expect(files.truncate(handle, size)).toBe(0)
  files.close(handle)
}
const empty = (files: Files): void => {
  const handle = files.open(ROOT_INO, PATH, OpenFlag.WRITE | OpenFlag.TRUNC, 0)
  expect(handle).toBeGreaterThan(0)
  files.close(handle)
}
test("a file of the longest size with few pages is emptied at once", () => {
  const memory = newMemory(at)
  formatFiles(memory, at, Durable.NO)
  const files = new Files(memory, at, Row.FILLS)
  expect(files.pend(PATH, SOURCE, LONGEST)).toBe(0)
  const found = newStat()
  files.stat(ROOT_INO, PATH, true, found)
  // The last of these steps finds another length, and those before it are done.
  expect(files.fillContents(found.row, SOURCE, BYTES)).toBeLessThan(0)
  const other = new SteppedFiles(memory, at, Row.EMPTIES)
  let steps = 0
  other.afterStep = () => void steps++
  empty(other)
  expect(steps).toBeLessThanOrEqual(Math.ceil(PAGES / STEP_PAGES))
  other.stat(ROOT_INO, PATH, true, found)
  expect([found.size, found.aux]).toEqual([0, 0])
  expect(check(other)).toEqual([])
})
