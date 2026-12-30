/** What one program leaves in the kernel's own buffers must not reach the next one. */
import { makeTask } from "../../../kernel/worker/task/task.ts"
import { expect, test } from "bun:test"
import { ContinuationAbi } from "../../../interrupt/continuation-abi.ts"
import { NO_DEADLINE } from "../../../kernel/abi/placement.ts"
import { Guest } from "../../../kernel/abi/wire.ts"
import {
  dropLarge,
  forget,
  type Image,
  PAGE,
  Program,
  save,
  type Snapshot,
  spareMemory,
} from "../../../kernel/worker/program.ts"
import { NONE } from "../../../kernel/tables/layout.ts"

const SECRET = 0x5e
const ARENA = 1024
const PAGES = 2

/** An instance whose program says what we want about its memory. */
function imageOf(pages: number, stackPointer: number, top: number, real = PAGES): Image {
  const memory = new WebAssembly.Memory({ initial: real })
  const guest = new Guest()
  guest.bind(memory)
  guest.view.setUint32(ARENA + ContinuationAbi.header.top, top, true)
  const program = new Program("liar", 0)
  program.stackTop = PAGE
  program.fork = { files: 1, stackPointer: 0, started: 0, setMode: 0 }
  const exports = { memory, __wafflify_arena: () => ARENA, __wafflify_get_i32: () => stackPointer }
  const seat = {
    proc: undefined as never,
    dispatch: undefined,
    progress: 0,
    deadline: NO_DEADLINE,
    isLeft: false,
    request: undefined,
  }
  return {
    program,
    place: { seat, guest, imports: {}, pause: () => undefined as never } as never,
    exports: exports as never,
    memory,
    size: { value: pages },
    number: NONE,
    makeOn: (make) => make(),
    start: () => undefined,
    main: () => undefined,
    lenders: [],
    resetCopies: [],
    spoiled: false,
    used: false,
  }
}
/** The kernel uses the buffer of a saved program again. This one held something secret. */
function primed(): void {
  const bytes = new Uint8Array(PAGE * 64).fill(SECRET)
  forget({ proc: makeTask(1, 1), bytes, ranges: [], pages: 0, arena: 0, shared: false })
}
/** The bytes that go into the memory of whoever continues, if there are any. */
function saved(image: Image, stackOnly: boolean): Uint8Array {
  primed()
  let snapshot: Snapshot | undefined
  try {
    snapshot = save(image, makeTask(2, 2), stackOnly)
  } catch (error) {
    expect(error).toBeInstanceOf(RangeError)
  }
  if (!snapshot) return new Uint8Array(0)
  return snapshot.bytes.subarray(
    0,
    snapshot.ranges.reduce((sum, { from, end }) => sum + end - from, 0),
  )
}

for (const [name, image, stackOnly] of [
  ["a size larger than the memory", imageOf(PAGES + 5, 4096, ARENA), false],
  ["a negative size", imageOf(-1, 4096, ARENA), false],
  ["a saved stack that ends outside the memory", imageOf(PAGES, 4096, PAGE * 8), true],
  ["a saved stack that ends before it begins", imageOf(PAGES, 4096, 0), true],
  ["a stack pointer outside the memory", imageOf(PAGES, PAGE * 9, ARENA), true],
] as const)
  test(`${name} shows nothing of another program`, () =>
    expect(saved(image, stackOnly)).not.toContain(SECRET))

test("a program that tells the truth is saved whole", () => {
  expect(saved(imageOf(PAGES, 4096, ARENA + 64), false).length).toBe(PAGES * PAGE - 4096 + 128)
})

const LARGE = 256
const free = (bytes: Uint8Array): void =>
  forget({ proc: makeTask(1, 1), bytes, ranges: [], pages: 0, arena: 0, shared: false })
const saveLarge = (pages: number): Snapshot =>
  save(imageOf(pages, 4096, ARENA + 64, pages), makeTask(2, 2), false)!

test("a small program does not get the buffer of a very large one", () => {
  free(new Uint8Array(LARGE * PAGE))
  const small = save(imageOf(PAGES, 4096, ARENA + 64), makeTask(2, 2), false)!
  expect(small.bytes.length).toBeLessThan(LARGE * PAGE)
})

test("a large program that forks again gets its buffer back, which counts while it is kept", () => {
  let kept = 0
  dropLarge()
  spareMemory.counts = (pages) => void (kept += pages)
  const { bytes } = saveLarge(LARGE)
  expect(kept).toBe(0)
  free(bytes)
  expect(kept).toBe(bytes.length / PAGE)
  expect(saveLarge(LARGE + 1).bytes).toBe(bytes)
  expect(kept).toBe(0)
  free(bytes)
  expect(saveLarge(LARGE * 2).bytes).not.toBe(bytes)
  expect(kept).toBe(0)
  free(bytes)
  expect([dropLarge(), dropLarge()]).toEqual([true, false])
  expect(kept).toBe(0)
})
