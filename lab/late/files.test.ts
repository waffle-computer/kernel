/** A Worker that dies while it writes the contents that the page has brought. */
import { expect, test } from "bun:test"
import { Files } from "../combined/files.ts"
import { check } from "../files/src/shared/check.ts"
import { kernelLayout, newMemory } from "../combined/kernel/memory.ts"
import { Head, PAGE } from "../files/src/shared/layout.ts"
import { SharedStore, stepPages } from "../files/src/shared/shared-store.ts"
import { newStat, OpenFlag, ROOT_INO, SOURCE_WORDS } from "../files/src/store.ts"

class Stopped extends Error {}
class DoomedFiles extends Files {
  steps = 0
  stopAt = Infinity
  protected override set(address: number, value: number): void {
    if (this.steps++ === this.stopAt) throw new Stopped()
    super.set(address, value)
  }
}
const at = kernelLayout({ pages: 2048 })
/** Several steps, so that a part of it is there when the Worker dies between two of them. */
const LENGTH = Math.floor(2.5 * stepPages(at)) * PAGE + 100
const BYTES = Uint8Array.from({ length: LENGTH }, (_, i) => (i * 31 + (i >> 12)) & 255)
const SOURCE = Int32Array.from({ length: SOURCE_WORDS }, (_, i) => i - 3)
const DEAD = 2
const NEXT = 3

function fresh(): { dead: DoomedFiles; next: Files; ino: number } {
  const memory = newMemory(at)
  SharedStore.format(memory, at, false)
  const next = new Files(memory, at, NEXT)
  expect(next.pend("/late", SOURCE, LENGTH)).toBe(0)
  const found = newStat()
  next.stat(ROOT_INO, "/late", true, found)
  return { dead: new DoomedFiles(memory, at, DEAD), next, ino: found.row }
}
function contents(files: Files): Uint8Array {
  const handle = files.open(ROOT_INO, "/late", OpenFlag.READ, 0)
  const into = new Uint8Array(LENGTH + 1)
  let n = 0
  for (let got = 1; got > 0; n += got) got = files.read(handle, into.subarray(n), n)
  files.close(handle)
  return into.subarray(0, n)
}

test("contents that arrived in part never show, and another Worker can bring them again", () => {
  const whole = fresh()
  const free = whole.next.w[Head.PAGES_LEFT]!
  expect(whole.dead.fillContents(whole.ino, SOURCE, BYTES)).toBe(0)
  const used = free - whole.next.w[Head.PAGES_LEFT]!
  const all = whole.dead.steps
  let pending = 0
  // Every word at the edges of the steps, and some in between.
  for (let stop = 0; stop < all; stop += stop % 1000 < 40 || all - stop < 60 ? 1 : 37) {
    const { dead, next, ino } = fresh()
    dead.stopAt = stop
    expect(() => dead.fillContents(ino, SOURCE, BYTES)).toThrow(Stopped)
    next.recover(DEAD)
    expect(check(next)).toEqual([])
    // A program that opens it now asks for it.
    expect(next.sourceOf(ino)).toEqual(SOURCE)
    pending++
    expect(next.fillContents(ino, SOURCE, BYTES)).toBe(0)
    expect(next.isElsewhere(ino)).toBe(false)
    expect(free - next.w[Head.PAGES_LEFT]!).toBe(used)
    if (stop % 5 === 0) expect(Buffer.compare(contents(next), BYTES)).toBe(0)
  }
  expect(pending).toBeGreaterThan(50)
})

test("a program that gets another version is the old one or the new one, wherever the Worker dies", () => {
  const PATH = "/program"
  const versions = [{ source: SOURCE, size: 33 }, { source: SOURCE.map((word) => word + 100), size: 77 }] as const
  const install = (files: Files, version: 0 | 1): number => files.imageFile(PATH, versions[version].source, versions[version].size)
  const seen = [0, 0]
  for (let stop = 0; ; stop++) {
    const { dead, next } = fresh()
    expect(install(next, 0)).toBe(0)
    dead.stopAt = stop
    let isOver = false
    try {
      isOver = install(dead, 1) === 0
    } catch (error) {
      if (!(error instanceof Stopped)) throw error
      next.recover(DEAD)
    }
    expect(check(next)).toEqual([])
    const found = newStat()
    expect(next.stat(ROOT_INO, PATH, false, found)).toBe(0)
    const version = versions.findIndex(({ size }) => size === found.size)
    expect(found.source).toEqual(versions[version]!.source)
    seen[version]!++
    if (isOver) break
  }
  expect(seen[0]).toBeGreaterThan(5)
  expect(seen[1]).toBeGreaterThan(0)
})

const PROGRAM = "/program"
const NEWER = SOURCE.map((word) => word + 100)
const NEWER_SIZE = 77
/** As after a revert to main's kernel, which brings a program's contents into the volume when it is first read. */
function readBefore(): ReturnType<typeof fresh> {
  const made = fresh()
  expect(made.next.imageFile(PROGRAM, SOURCE, LENGTH)).toBe(0)
  const found = newStat()
  made.next.stat(ROOT_INO, PROGRAM, false, found)
  expect(made.next.fillContents(found.row, SOURCE, BYTES)).toBe(0)
  expect(made.next.isElsewhere(found.row)).toBe(false)
  return { ...made, ino: found.row }
}
test("a program whose contents are here gets another version too, and is never a part of the old one", () => {
  const free = fresh().next.w[Head.PAGES_LEFT]!
  let old = 0
  let isOver = false
  for (let stop = 0; !isOver; stop += stop < 60 ? 1 : 97) {
    const { dead, next, ino } = readBefore()
    dead.stopAt = stop
    try {
      isOver = dead.imageFile(PROGRAM, NEWER, NEWER_SIZE) === 0
    } catch (error) {
      if (!(error instanceof Stopped)) throw error
      next.recover(DEAD)
    }
    expect(check(next)).toEqual([])
    const found = newStat()
    next.stat(ROOT_INO, PROGRAM, false, found)
    old += Number(!next.isElsewhere(ino))
    if (next.isElsewhere(ino)) expect(next.sourceOf(ino)).toEqual(NEWER)
    else expect(found.size).toBe(LENGTH)
    expect(next.imageFile(PROGRAM, NEWER, NEWER_SIZE)).toBe(0)
    next.stat(ROOT_INO, PROGRAM, false, found)
    expect([found.size, next.sourceOf(ino)]).toEqual([NEWER_SIZE, NEWER])
    // The hash of `/program` has a place of its own.
    expect(free - next.w[Head.PAGES_LEFT]!).toBeLessThan(2)
  }
  expect(old).toBeGreaterThan(5)
})

test("a program that somebody has written to stays, whichever kernel brought its contents", () => {
  const { next, ino } = readBefore()
  const handle = next.open(ROOT_INO, PROGRAM, OpenFlag.WRITE, 0)
  expect(next.write(handle, new Uint8Array([1]), 5)).toBe(1)
  next.close(handle)
  expect(next.imageFile(PROGRAM, NEWER, NEWER_SIZE)).toBe(0)
  expect(next.isElsewhere(ino)).toBe(false)
  const found = newStat()
  next.stat(ROOT_INO, PROGRAM, false, found)
  expect(found.size).toBe(LENGTH)
})
