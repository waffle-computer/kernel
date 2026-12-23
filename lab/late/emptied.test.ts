/** A long file whose contents are elsewhere is emptied in steps, while others bring its contents, also in steps. Any of them may end in between. */
import { expect, test } from "bun:test"
import { Files } from "../combined/files.ts"
import { PAGE_OWNER } from "../combined/kernel/layout.ts"
import { kernelLayout, newMemory } from "../combined/kernel/memory.ts"
import { check } from "../files/src/shared/check.ts"
import { HAS_SOURCE, PAGE } from "../files/src/shared/layout.ts"
import { SharedStore } from "../files/src/shared/shared-store.ts"
import { Errno, newStat, OpenFlag, ROOT_INO, SOURCE_WORDS } from "../files/src/store.ts"

const PAGES = 2048
const LENGTH = 600 * PAGE + 77
const SOURCE = new Int32Array(SOURCE_WORDS).fill(4711)
const OTHER = new Int32Array(SOURCE_WORDS).fill(42)
/** No page is like another, and none is empty. */
const CONTENTS = new Uint8Array(LENGTH).map((_, i) => 1 + ((i >> 12) % 251))
const PATH = "/program"
const HANDLE = OpenFlag.READ | OpenFlag.WRITE

class Ended extends Error {}
/** Something happens before step number `step` of what `files` does. The lock is free then. */
function before(files: Files, step: number, happens: () => void): void {
  const { lock } = files
  const take = lock.take.bind(lock)
  let steps = 0
  lock.take = () => {
    if (++steps === step) happens()
    return take()
  }
}
function endsBefore(files: Files, step: number, work: () => void): boolean {
  before(files, step, () => {
    throw new Ended()
  })
  try {
    work()
    return false
  } catch (error) {
    if (!(error instanceof Ended)) throw error
    return true
  }
}
/** Programs in Workers of their own, and a file of the page's with `there` steps of its contents. */
function setUp(there: number): { worker(): Files } {
  const at = kernelLayout({ pages: PAGES })
  const memory = newMemory(at)
  SharedStore.format(memory, at, false)
  let workers = PAGE_OWNER + 1
  const worker = (): Files => new Files(memory, at, ++workers)
  expect(worker().imageFile(PATH, SOURCE, LENGTH)).toBe(0)
  const filler = worker()
  const { row } = look(filler)
  if (there > 0) expect(endsBefore(filler, there + 1, () => filler.fillContents(row, SOURCE, CONTENTS))).toBe(true)
  return { worker }
}
function look(files: Files): { size: number; row: number; isElsewhere: boolean; source: Int32Array } {
  const out = newStat()
  files.actFor(0, 0)
  expect(files.stat(ROOT_INO, PATH, true, out)).toBe(0)
  return { size: out.size, row: out.row, isElsewhere: out.aux === HAS_SOURCE, source: out.source }
}
const emptiers: Record<string, (files: Files) => void> = {
  "opens it to write it anew": (files) => {
    files.actFor(0, 0)
    files.close(files.open(ROOT_INO, PATH, HANDLE | OpenFlag.TRUNC, 0))
  },
  "cuts it off": (files) => {
    files.actFor(0, 0)
    const handle = files.open(ROOT_INO, PATH, HANDLE, 0)
    files.truncate(handle, 0)
    files.close(handle)
  },
}
/** A file that counts as complete has only bytes of its own: all of them, or those up to where whoever emptied it has come. */
function expectOwnBytes(files: Files, size: number): void {
  if (size !== LENGTH) expect(size % PAGE).toBe(0)
  const into = new Uint8Array(size)
  const handle = files.open(ROOT_INO, PATH, OpenFlag.READ, 0)
  for (let at = 0; at < size; ) at += files.read(handle, into.subarray(at), at)
  files.close(handle)
  expect(Buffer.compare(into, CONTENTS.subarray(0, size))).toBe(0)
}
/** Its contents are there, or they can still come. */
function expectSound(files: Files): number {
  const { size, row, isElsewhere } = look(files)
  if (isElsewhere) expect(files.fillContents(row, SOURCE, CONTENTS)).toBe(0)
  const now = look(files)
  expect([now.size, now.isElsewhere]).toEqual([isElsewhere ? LENGTH : size, false])
  expectOwnBytes(files, now.size)
  expect(check(files)).toEqual([])
  return now.size
}

for (const [name, empty] of Object.entries(emptiers)) {
  test(`whoever ${name} ends between two steps, and the file can still be read`, () => {
    const sizes = new Set<number>()
    for (let step = 1; step < 9; step++) {
      const { worker } = setUp(9)
      const emptier = worker()
      const hasEnded = endsBefore(emptier, step, () => empty(emptier))
      sizes.add(expectSound(worker()))
      if (!hasEnded) expect(look(worker()).size).toBe(0)
    }
    // All of it, some of it, and nothing.
    expect(sizes.size).toBeGreaterThan(2)
  })

  test(`whoever ${name} ends between any two steps while the contents arrive, and the file has only bytes of its own`, () => {
    const sizes = new Set<number>()
    for (let step = 1; step < 12; step++) {
      for (let last = 2; last < 7; last++) {
        const { worker } = setUp(0)
        const [emptier, filler, other] = [worker(), worker(), worker()]
        const { row } = look(other)
        before(filler, step, () => void endsBefore(emptier, last, () => empty(emptier)))
        expect(filler.fillContents(row, SOURCE, CONTENTS)).toBe(0)
        sizes.add(expectSound(other))
      }
    }
    expect(sizes.size).toBeGreaterThan(2)
  })

  test(`while somebody ${name}, somebody else who wants the contents gets no error, and both come to an end`, () => {
    for (let step = 1; step < 7; step++) {
      const { worker } = setUp(9)
      const [emptier, filler, other] = [worker(), worker(), worker()]
      const { row } = look(other)
      let answer = 0
      let size = 0
      before(emptier, step, () => {
        answer = filler.fillContents(row, SOURCE, CONTENTS)
        size = expectSound(other)
      })
      empty(emptier)
      expect(answer).toBe(0)
      expect(size % PAGE === 0 || size === LENGTH).toBe(true)
      expect(look(other).size).toBe(0)
      expect(check(other)).toEqual([])
    }
  })
}

test("an update that ended between two steps is done by the next start, also when that one has the old version again", () => {
  let ended = 0
  for (let step = 1; step < 9; step++) {
    for (const [source, length] of [[OTHER, 100], [SOURCE, LENGTH]] as const) {
      const { worker } = setUp(9)
      const page = worker()
      if (endsBefore(page, step, () => page.imageFile(PATH, OTHER, 100))) ended++
      const next = worker()
      expect(next.imageFile(PATH, source, length)).toBe(0)
      const { size, isElsewhere, source: now } = look(next)
      expect([size, isElsewhere, now[0]]).toEqual([length, true, source[0]])
      if (source === SOURCE) expect(expectSound(next)).toBe(LENGTH)
      expect(check(next)).toEqual([])
    }
  }
  expect(ended).toBeGreaterThan(4)
})

test("a part of a file whose contents are elsewhere cannot be kept without them", () => {
  const { worker } = setUp(9)
  const files = worker()
  files.actFor(0, 0)
  const handle = files.open(ROOT_INO, PATH, HANDLE, 0)
  for (const size of [1, 550 * PAGE, LENGTH, LENGTH + 1]) expect(files.truncate(handle, size)).toBe(-Errno.IO)
  files.close(handle)
  expect(look(files).isElsewhere).toBe(true)
  expect(expectSound(files)).toBe(LENGTH)
})
