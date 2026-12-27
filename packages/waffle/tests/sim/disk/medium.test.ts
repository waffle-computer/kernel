import { expect, test } from "bun:test"
import { Aim } from "./aims.ts"
import { AfterFailure, Medium, SECTOR, Survival, type Survivors } from "./medium.ts"
import { ROOT_BYTES } from "./whole-roots.ts"

const BLOCK = 4096
const plain = (): number => 0
const survive = (kind: Survival, at = 0, lengthsLost = 0): Survivors => ({ kind, at, lengthsLost })

function filled(value: number, length = SECTOR): Uint8Array {
  return new Uint8Array(length).fill(value)
}
function byteAt(medium: Medium, at: number): number {
  const byte = new Uint8Array(1)
  medium.read(byte, at)
  return byte[0]!
}
function savedMedium(blocks: number): Medium {
  const medium = new Medium()
  medium.resize(blocks * BLOCK)
  medium.write(filled(1, blocks * BLOCK), 0)
  medium.flush()
  return medium
}

test("a power cut takes what no flush has saved, and a length with it", () => {
  const medium = savedMedium(1)
  medium.resize(2 * BLOCK)
  medium.write(filled(2), 0)
  expect(byteAt(medium, 0)).toBe(2)
  medium.cutPower(survive(Survival.NONE), plain)
  expect(byteAt(medium, 0)).toBe(1)
  expect(medium.size).toBe(BLOCK)
})

test("a power cut finds the write it is to take, or to leave, by what that is about", () => {
  const cut = (survivors: Survivors): number[] => {
    const medium = savedMedium(4)
    medium.write(filled(2), 0, [Aim.CONTENTS])
    medium.write(filled(3), BLOCK, [Aim.LOG])
    medium.write(filled(4), 2 * BLOCK, [Aim.CONTENTS])
    expect(medium.has(survivors)).toBe(true)
    medium.cutPower(survivors, plain)
    return [0, 1, 2].map((block) => byteAt(medium, block * BLOCK))
  }
  expect(cut({ ...survive(Survival.EXCEPT), what: Aim.LOG })).toEqual([2, 1, 4])
  expect(cut({ ...survive(Survival.EXCEPT), what: Aim.CONTENTS })).toEqual([2, 3, 1])
  expect(cut({ ...survive(Survival.ONLY, 1), what: Aim.CONTENTS })).toEqual([2, 1, 1])
  expect(savedMedium(4).has({ ...survive(Survival.ONLY), what: Aim.LOG })).toBe(false)
})

test("the disk knows whether it has a whole root record, or has had one for certain", () => {
  const [root, piece] = [filled(1, ROOT_BYTES), filled(2, ROOT_BYTES - 1)]
  const loose = new Medium(2)
  loose.resize(2 * BLOCK)
  loose.write(root, BLOCK)
  loose.flush()
  loose.flush()
  const lost = loose.copy()
  // The third flush makes the first one certain, and what comes over it later changes nothing.
  loose.flush()
  loose.write(piece, BLOCK)
  expect(loose.mustHaveRoot).toBe(true)
  expect(loose.copy().mustHaveRoot).toBe(true)
  const over = lost.copy()
  over.write(piece, BLOCK)
  expect(over.mustHaveRoot).toBe(false)
  // Whoever opens the file now finds it.
  expect(lost.mustHaveRoot).toBe(true)

  const left = lost.copy()
  const [none, all] = [survive(Survival.NONE), survive(Survival.ALL)]
  lost.cutLoosely([none, none, none], plain)
  expect(lost.mustHaveRoot).toBe(false)
  left.cutLoosely([all, none, none], plain)
  expect(left.mustHaveRoot).toBe(true)

  const torn = new Medium()
  torn.write(piece, 0)
  torn.write(root, SECTOR)
  torn.flush()
  expect(torn.mustHaveRoot).toBe(false)
  // The rest of it comes with another write.
  const whole = piece.slice().fill(3)
  torn.wantRoot(filled(3, ROOT_BYTES))
  torn.write(whole, 0)
  expect(torn.mustHaveRoot).toBe(false)
  torn.write(filled(3, 1), ROOT_BYTES - 1)
  expect(torn.mustHaveRoot).toBe(true)
})

test("a flush makes writes and lengths stay", () => {
  const medium = savedMedium(1)
  medium.resize(2 * BLOCK)
  medium.write(filled(2), BLOCK)
  medium.flush()
  medium.cutPower(survive(Survival.NONE), plain)
  expect(byteAt(medium, BLOCK)).toBe(2)
  expect(medium.size).toBe(2 * BLOCK)
})

test("an older version of a sector can be the one that survives", () => {
  const medium = savedMedium(1)
  medium.write(filled(2), 0)
  medium.write(filled(3), 0)
  medium.cutPower(survive(Survival.FIRST, 1), plain)
  expect(byteAt(medium, 0)).toBe(2)
})

test("one write can survive alone, or be lost alone", () => {
  for (const [kind, expected] of [
    [Survival.ONLY, [1, 3]],
    [Survival.EXCEPT, [2, 1]],
  ] as const) {
    const medium = savedMedium(2)
    medium.write(filled(2), 0)
    medium.write(filled(3), BLOCK)
    medium.cutPower(survive(kind), plain)
    expect([byteAt(medium, 0), byteAt(medium, BLOCK)]).toEqual(expected.slice())
  }
})

test("a write past a length that was lost makes the file long enough for itself", () => {
  const medium = savedMedium(1)
  medium.resize(2 * BLOCK)
  medium.write(filled(2), BLOCK)
  medium.cutPower(survive(Survival.ALL, 0, 1), plain)
  expect(medium.size).toBe(BLOCK + SECTOR)
  expect(byteAt(medium, BLOCK)).toBe(2)
})

test("bytes that a failed flush forgot are read until the power goes, and no later flush saves them", () => {
  const medium = savedMedium(2)
  medium.write(filled(2), 0)
  medium.failFlush(survive(Survival.NONE), AfterFailure.FORGOTTEN, plain)
  expect(byteAt(medium, 0)).toBe(2)
  medium.write(filled(3), BLOCK)
  medium.flush()
  expect(medium.isSaved).toBe(false)
  medium.cutPower(survive(Survival.ALL), plain)
  expect([byteAt(medium, 0), byteAt(medium, BLOCK)]).toEqual([1, 3])
})

test("a write to the same page saves what was forgotten there", () => {
  const medium = savedMedium(1)
  medium.write(filled(2), 0)
  medium.failFlush(survive(Survival.NONE), AfterFailure.FORGOTTEN, plain)
  medium.write(filled(3), SECTOR)
  medium.flush()
  medium.cutPower(survive(Survival.NONE), plain)
  expect([byteAt(medium, 0), byteAt(medium, SECTOR)]).toEqual([2, 3])
})

test("where a failed flush leaves its writes waiting, a later one saves them", () => {
  const medium = savedMedium(1)
  medium.write(filled(2), 0)
  medium.failFlush(survive(Survival.NONE), AfterFailure.WAITING, plain)
  medium.flush()
  medium.cutPower(survive(Survival.NONE), plain)
  expect(byteAt(medium, 0)).toBe(2)
})

test("zeros where nothing ever was make the file longer, and others take away what was there", () => {
  const medium = savedMedium(1)
  const zeros = new Uint8Array(BLOCK)
  medium.resize(3 * BLOCK)
  medium.write(zeros, BLOCK)
  const longer = medium.copy()
  longer.cutPower(survive(Survival.ALL, 0, 1), plain)
  expect(longer.size).toBe(2 * BLOCK)

  medium.write(filled(2), 2 * BLOCK)
  medium.write(zeros, 2 * BLOCK)
  medium.write(zeros, 0)
  const older = medium.copy()
  older.cutPower(survive(Survival.FIRST, 2), plain)
  expect([byteAt(older, 0), byteAt(older, 2 * BLOCK)]).toEqual([1, 2])
  medium.cutPower(survive(Survival.ALL), plain)
  expect([byteAt(medium, 0), byteAt(medium, 2 * BLOCK)]).toEqual([0, 0])
})

test("only new zeros leave nothing for a power cut to try", () => {
  const medium = savedMedium(1)
  const zeros = new Uint8Array(BLOCK)
  medium.resize(3 * BLOCK)
  medium.write(zeros, BLOCK)
  // The file could lose its new length.
  expect(medium.isIdle).toBe(false)
  medium.flush()
  expect(medium.isIdle).toBe(false)
  medium.write(zeros, 2 * BLOCK)
  expect(medium.isIdle).toBe(true)
  medium.write(zeros, 0)
  expect(medium.isIdle).toBe(false)
})

test("a copy goes its own way", () => {
  const medium = savedMedium(1)
  medium.write(filled(2), 0)
  medium.copy().cutPower(survive(Survival.NONE), plain)
  expect(byteAt(medium, 0)).toBe(2)
})

test("a disk without an order shows only lengths that the file had, unless many of them are lost", () => {
  const medium = new Medium(2)
  medium.resize(8 * SECTOR)
  medium.write(filled(1), 0)
  medium.flush()
  medium.resize(16 * SECTOR)
  medium.write(filled(2), 9 * SECTOR)
  const [lengthLost, manyLost, allLost] = [medium.copy(), medium.copy(), medium.copy()]
  lengthLost.cutLoosely([survive(Survival.ALL), survive(Survival.ALL, 0, 1)], () => 0)
  manyLost.cutLoosely([survive(Survival.ALL), survive(Survival.ALL, 0, 2)], () => 0)
  allLost.cutLoosely([survive(Survival.ALL), survive(Survival.NONE)], () => 0)
  expect([lengthLost, manyLost, allLost].map(({ size }) => size / SECTOR)).toEqual([16, 10, 8])
})
