import { expect, test } from "bun:test"
import { FileInMemory } from "../../../store/disk/memory-file.ts"
import { SEGMENT } from "../../../store/disk/space.ts"

const filled = (length: number, byte: number): Uint8Array => new Uint8Array(length).fill(byte)

test("bytes come back over the border of two parts, and what nobody wrote is zero", () => {
  const file = new FileInMemory()
  file.truncate(4 * SEGMENT)
  expect(file.used).toBe(0)
  file.write(filled(8, 7), { at: 2 * SEGMENT - 4 })
  expect(file.used).toBe(2 * SEGMENT)
  const into = filled(12, 1)
  expect(file.read(into, { at: 2 * SEGMENT - 6 })).toBe(12)
  expect(Array.from(into)).toEqual([0, 0, 7, 7, 7, 7, 7, 7, 7, 7, 0, 0])
  const early = filled(4, 1)
  expect(file.read(early, { at: SEGMENT - 2 })).toBe(4)
  expect(Array.from(early)).toEqual([0, 0, 0, 0])
})
test("a vacated part gives its memory back, and is zero again", () => {
  const made: Uint8Array<ArrayBuffer>[] = []
  const file = new FileInMemory((bytes) => made[made.push(new Uint8Array(bytes)) - 1]!)
  file.write(filled(SEGMENT + 1, 7), { at: 0 })
  file.vacate(0)
  expect([made[0]!.length, file.used]).toEqual([0, SEGMENT])
  const into = filled(2, 1)
  file.read(into, { at: SEGMENT - 1 })
  expect(Array.from(into)).toEqual([0, 7])
})
test("a read ends with the file", () => {
  const file = new FileInMemory()
  file.write(filled(3, 7), { at: 0 })
  expect(file.read(filled(8, 1), { at: 1 })).toBe(2)
  expect(file.read(filled(8, 1), { at: 5 })).toBe(0)
})
