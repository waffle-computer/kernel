/** What a call gets of a program's memory. That it cannot look twice is for the compiler: each line it must refuse is marked. */
import { expect, test } from "bun:test"
import {
  E2BIG,
  EFAULT,
  Gathered,
  Guest,
  type GuestMemory,
  PATH_MAX,
} from "../../../kernel/abi/wire.ts"

const SIZE = 65536
const LAST = SIZE - 1
const TOP = 0x1_0000_0000

/** The memory, and a call's side of it. */
function memory(): { own: Uint8Array; guest: GuestMemory } {
  const guest = new Guest()
  guest.bind(new WebAssembly.Memory({ initial: 1 }))
  return { own: guest.bytes, guest }
}
const textOf = ({ bytes, length }: Gathered): string =>
  new TextDecoder().decode(bytes.subarray(0, length))

test("a call can write to the memory and lend it, and not look into it", () => {
  const { guest, own } = memory()
  const refused = [
    // @ts-expect-error a byte that nobody has copied
    (): number => guest.bytes[0],
    // @ts-expect-error a whole part of it
    (): Uint8Array => guest.bytes.subarray(0, 4),
    // @ts-expect-error a copy that the memory makes, which nobody checks the length of
    (): unknown => guest.bytes.slice(0, 4),
    // @ts-expect-error a number
    (): number => guest.view.getUint32(0, true),
    // @ts-expect-error the memory itself
    (): unknown => guest.memory,
    // @ts-expect-error into a buffer of ours, past `copyTo`
    (): void => new Uint8Array(4).set(guest.bytes.subarray(0, 4)),
  ]
  expect(refused.length).toBe(6)
  guest.bytes.set([1, 2], 8)
  guest.view.setUint16(10, 0x0403, true)
  expect(Array.from(own.subarray(8, 12))).toEqual([1, 2, 3, 4])
})
test("the memory ends where its program says, also after that has changed", () => {
  const own = { value: 1 }
  const guest = new Guest()
  guest.bind(new WebAssembly.Memory({ initial: 3 }), undefined, own)
  const list = new Uint32Array([SIZE + 8, 0])
  guest.all.set(new TextEncoder().encode("name"), SIZE - 2)
  guest.all.set(new Uint8Array(list.buffer), SIZE + 4)
  const seen = (): unknown => {
    const text = new Gathered()
    return [
      guest.holds(SIZE - 1, 2),
      guest.path(SIZE - 2, 4),
      guest.pointers(SIZE + 4, 4),
      guest.addString(text, SIZE - 2, 100) || textOf(text),
      guest.pages(),
    ]
  }
  const outside = [false, undefined, -EFAULT, -EFAULT, 1]
  const inside = [true, "name", [SIZE + 8], "name\0", 2]
  expect(seen()).toEqual(outside)
  own.value = 2
  expect(seen()).toEqual(inside)
  // Another program, which is smaller.
  own.value = 1
  guest.follow()
  expect(seen()).toEqual(outside)
  expect(guest.all.length).toBe(3 * SIZE)
})
test("a copy stays as it was, and there is none of what is not all in memory", () => {
  const { guest, own } = memory()
  own.fill(7)
  const copy = guest.take(SIZE - 4, 4)!
  own.fill(9)
  expect([copy.byteLength, copy.getUint32(0, true)]).toEqual([4, 0x07070707])
  for (const [ptr, length] of [
    [SIZE - 4, 5],
    [SIZE, 1],
    [TOP - 1, 1],
    [0, SIZE + 1],
    [0, TOP - 1],
    [TOP - 1, TOP - 1],
  ] as const) {
    expect(guest.take(ptr, length)).toBeUndefined()
    expect(guest.copyTo(new Uint8Array(8), 0, ptr, length)).toBe(false)
  }
  expect(guest.take(SIZE, 0)?.byteLength).toBe(0)
})
test("a path is read when all of it is in memory, and otherwise not even the part that is", () => {
  const { guest, own } = memory()
  own.set(new TextEncoder().encode("name"), SIZE - 4)
  expect([guest.path(SIZE - 4, 4), guest.path(SIZE - 4, 2), guest.path(SIZE, 0)]).toEqual([
    "name",
    "na",
    "",
  ])
  for (const [ptr, length] of [
    [SIZE - 4, 5],
    [SIZE - 4, TOP - 1],
    [SIZE, 1],
    [-1, 1],
    [0, -1],
  ] as const)
    expect(guest.path(ptr, length)).toBeUndefined()
  // More than the limit is only seen to be too long.
  expect(guest.path(0, SIZE)?.length).toBe(PATH_MAX)
})
test("a list of pieces is copied before anybody uses it, from any address", () => {
  const { guest, own } = memory()
  new DataView(own.buffer).setUint32(5, 0x11223344, true)
  new DataView(own.buffer).setUint32(9, 0xfffffff0, true)
  const pieces = guest.pieces(5, 1)!
  own.fill(0)
  expect(Array.from(pieces.subarray(0, 2))).toEqual([0x11223344, 0xfffffff0])
  expect(guest.pieces(SIZE - 8, 1)).toBeDefined()
  expect(guest.pieces(SIZE - 7, 1)).toBeUndefined()
  expect(guest.pieces(0, 1024)).toBeDefined()
  expect(guest.pieces(SIZE - 8, 1024)).toBeUndefined()
})
test("a list of no pieces and an empty piece may be anywhere", () => {
  const { guest, own } = memory()
  new DataView(own.buffer).setUint32(0, 0xfffffff0, true)
  expect(guest.pieces(0xfffffff0, 0)).toBeDefined()
  const [at, length] = guest.pieces(0, 1)!
  expect([at, length]).toEqual([0, 0])
  expect(guest.holds(at!, length!)).toBe(true)
})
test("a list of pointers ends with a null pointer, or it is refused", () => {
  const { guest, own } = memory()
  const words = new Uint32Array(own.buffer)
  words.set([3, 2, 1, 0], 4)
  expect(guest.pointers(16, 3)).toEqual([3, 2, 1])
  expect(guest.pointers(16, 2)).toBe(-E2BIG)
  expect(guest.pointers(28, 0)).toEqual([])
  words[words.length - 1] = 1
  expect(guest.pointers(SIZE - 4, 10)).toBe(-EFAULT)
  expect(guest.pointers(SIZE - 3, 10)).toBe(-EFAULT)
  expect(guest.pointers(TOP - 4, 10)).toBe(-EFAULT)
})
test("strings are added with their NUL, as long as they may be", () => {
  const { guest, own } = memory()
  own.set(new TextEncoder().encode("one\0two\0"), 100)
  own[LAST] = 0x78
  const into = new Gathered()
  expect([guest.addString(into, 100, 4), guest.addString(into, 104, 100)]).toEqual([0, 0])
  expect(textOf(into)).toBe("one\0two\0")
  expect(guest.addString(into, 100, 3)).toBe(-E2BIG)
  expect(guest.addString(into, LAST, 100)).toBe(-EFAULT)
  expect(guest.addString(into, TOP - 1, 100)).toBe(-EFAULT)
  // What did not fit is not counted.
  expect(textOf(into)).toBe("one\0two\0")
  own.fill(0x61, 0, 10_000)
  own[10_000] = 0
  expect(guest.addString(into, 0, SIZE)).toBe(0)
  expect(textOf(into)).toBe(`one\0two\0${"a".repeat(10_000)}\0`)
})
test("a word that changes can be compared, and nothing else", () => {
  const { guest, own } = memory()
  new Int32Array(own.buffer)[2] = -5
  expect([guest.isStill32(8, -5), guest.isStill32(8, 5)]).toEqual([true, false])
  expect([guest.isStill64(8, 0xfffffffbn), guest.isStill64(8, -5n)]).toEqual([true, false])
})
/** Another thread makes the memory one page larger right before the look at its end that `left` counts down to. */
class GrowingGuest extends Guest {
  private left: number
  private readonly pages = new Int32Array(new SharedArrayBuffer(4))
  constructor(left: number) {
    super()
    this.left = left
    this.pages[0] = 1
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true })
    this.bind(memory, { words: this.pages, at: 0 })
  }
  override holds(ptr: number, length: number): boolean {
    if (this.left-- === 0) this.pages[0] = this.memory.grow(1) + 1
    return super.holds(ptr, length)
  }
}
test("a list may go on behind the end that the memory had when the look at it began", () => {
  for (let left = 0; left < 4; left++) {
    const guest = new GrowingGuest(left)
    guest.view.setUint32(SIZE - 8, 1, true)
    guest.view.setUint32(SIZE - 4, 2, true)
    // The new page begins with a null pointer. The third look is the first that needs it.
    expect([left, guest.pointers(SIZE - 8, 10)]).toEqual([left, left < 3 ? [1, 2] : -EFAULT])
  }
})
