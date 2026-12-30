/**
 * One program fills a long file whose contents are elsewhere, and another one empties it. Both go in steps. Whoever looks
 * in between may see the file as it was before, a part of it from the start on, or an empty one, but never a hole.
 */
import { expect, test } from "bun:test"
import { BLOCK as WAIT } from "../../../kernel/abi/calls.ts"
import { check } from "../../kernel/audit/store.ts"
import { Files, newMemory, SharedLock, stepPages, formatFiles } from "../../kernel/core.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { PAGE, STEP_PAGES, Durable } from "../../../kernel/tables/store.ts"
import { newStat, OpenFlag, ROOT_INO, SOURCE_WORDS } from "../../../kernel/tables/files.ts"

const at = kernelLayout({ processes: 32, pipes: 16, blocks: 32, rows: 64, pages: 2048 })
/** Three steps to empty it, and many more to fill it. */
const PAGES = 2 * STEP_PAGES + 88
const FILL_STEPS = Math.ceil(PAGES / stepPages(at))
const BYTES = new Uint8Array(PAGES * PAGE - 100)
for (let i = 0; i < BYTES.length; i++) BYTES[i] = (i * 31 + (i >> 12)) | 1
const SOURCE = Int32Array.from({ length: SOURCE_WORDS }, (_, i) => i - 3)
const PATH = "/late"
const LONGEST = 4 * 2 ** 30
const Row = { EMPTIES: 2, FILLS: 3, LOOKS: 4 } as const

/** What the one that empties has others do after each of its steps. */
let afterStep = (): void => {}
const { stepAside } = SharedLock.prototype
SharedLock.prototype.stepAside = function stepAsideAndTell(): void {
  stepAside.call(this)
  afterStep()
}
class Ended extends Error {}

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

interface World {
  readonly empties: Files
  readonly fills: Filler
  readonly row: number
  /** The file, or `undefined` while its contents are elsewhere. */
  look(): Uint8Array | undefined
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
  return {
    empties: new Files(memory, at, Row.EMPTIES),
    fills: new Filler(memory, at, Row.FILLS),
    row,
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
function expectNoHole(bytes: Uint8Array | undefined): void {
  if (bytes) expect(Buffer.compare(bytes, BYTES.subarray(0, bytes.length))).toBe(0)
}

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
/** So many steps of the one that fills between any two of the other one. */
const PACES = [0, 1, 3, 4, 5, 6, 8, FILL_STEPS]
/** So many of its steps before the other one begins. */
const LEADS = [0, 1, 4, 8, FILL_STEPS - 1]
/** With more steps than that, neither gets done. */
const STEPS_MOST = 200

function each(there: number, use: (world: World, pace: number, name: string) => void): void {
  for (const lead of LEADS) {
    for (const pace of PACES) {
      const made = world(there)
      made.fills.goOn(made.row, lead)
      try {
        use(made, pace, `${lead} steps before, ${pace} in between`)
      } finally {
        afterStep = () => {}
      }
    }
  }
}

for (const there of [0, FILL_STEPS - 1]) {
  test(`both come to an end, and the file is empty, with ${there} steps from before`, () => {
    each(there, ({ empties, fills, row, look }, pace, name) => {
      let steps = 0
      afterStep = () => {
        if (steps++ > STEPS_MOST) throw new Error(`neither gets done: ${name}`)
        fills.goOn(row, pace)
        expectNoHole(look())
      }
      empty(empties)
      afterStep = () => {}
      fills.goOn(row, FILL_STEPS + 1)
      expect(look()).toEqual(new Uint8Array(0))
    })
  })

  test(`the one that empties ends after a step, with ${there} steps from before`, () => {
    each(there, ({ empties, fills, row, look }, pace) => {
      for (const last of [1, 2]) {
        let steps = 0
        afterStep = () => {
          fills.goOn(row, pace)
          if (++steps === last) throw new Ended()
        }
        try {
          empty(empties)
        } catch (error) {
          if (!(error instanceof Ended)) throw error
        }
        afterStep = () => {}
        expectNoHole(look())
      }
      // Whoever wants the file then finds what is left, or all of it.
      fills.goOn(row, 2 * FILL_STEPS)
      const bytes = look()
      expect(bytes).toBeDefined()
      expectNoHole(bytes)
    })
  })
}

test("one that shortens the file to a part meets one that empties it, and one that fills it", () => {
  const PART = 3 * PAGE + 100
  for (const there of [0, 1, FILL_STEPS - 1]) {
    each(there, ({ empties, fills, row, look }, pace) => {
      const other = empties
      let steps = 0
      afterStep = () => {
        fills.goOn(row, pace)
        expectNoHole(look())
        // In the middle of emptying it, somebody else wants a part.
        if (steps++ === 0) shorten(fills, row, PART)
      }
      empty(other)
      afterStep = () => {}
      expect(look()).toEqual(new Uint8Array(0))
    })
    each(there, ({ empties, fills, row, look }, pace) => {
      afterStep = () => {
        fills.goOn(row, pace)
        expectNoHole(look())
      }
      shorten(empties, row, PART)
      afterStep = () => {}
      expect(look()).toEqual(BYTES.slice(0, PART))
    })
  }
})

test("a file of the longest size with few pages is emptied at once", () => {
  const memory = newMemory(at)
  formatFiles(memory, at, Durable.NO)
  const files = new Files(memory, at, Row.FILLS)
  expect(files.pend(PATH, SOURCE, LONGEST)).toBe(0)
  const found = newStat()
  files.stat(ROOT_INO, PATH, true, found)
  // The last of these steps finds another length, and those before it are done.
  expect(files.fillContents(found.row, SOURCE, BYTES)).toBeLessThan(0)
  const other = new Files(memory, at, Row.EMPTIES)
  let steps = 0
  afterStep = () => void steps++
  empty(other)
  afterStep = () => {}
  expect(steps).toBeLessThanOrEqual(Math.ceil(PAGES / STEP_PAGES))
  other.stat(ROOT_INO, PATH, true, found)
  expect([found.size, found.aux]).toEqual([0, 0])
  expect(check(other)).toEqual([])
})
