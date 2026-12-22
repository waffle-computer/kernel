/** What one program leaves in the kernel's own buffers must not reach the next one. */
import { expect, test } from "bun:test"
import { ContinuationAbi } from "../../packages/waffle/interrupt/continuation-abi.ts"
import { NO_DEADLINE } from "../abi/placement.ts"
import { Guest } from "../abi/wire.ts"
import { forget, type Image, PAGE, Program, save, type Snapshot } from "../combined/program.ts"
import { Task } from "../combined/task.ts"
import { NONE } from "../combined/kernel/layout.ts"

const SECRET = 0x5e
const ARENA = 1024
const PAGES = 2

/** An instance whose program says what we want about its memory. */
function imageOf(pages: number, stackPointer: number, top: number): Image {
  const memory = new WebAssembly.Memory({ initial: PAGES })
  const guest = new Guest()
  guest.bind(memory)
  guest.view.setUint32(ARENA + ContinuationAbi.header.top, top, true)
  const program = new Program("liar", 0)
  program.stackTop = PAGE
  program.fork = { companion: undefined as never, ordinals: [], stackPointer: 0, started: 0, setMode: 0 }
  const exports = { memory, __wafflify_arena: () => ARENA, __wafflify_get_i32: () => stackPointer }
  const seat = { proc: undefined as never, dispatch: undefined, progress: 0, deadline: NO_DEADLINE, request: undefined, first: 0 }
  return { program, place: { seat, guest, imports: {}, pause: () => undefined as never } as never, exports: exports as never, memory, size: { value: pages }, number: NONE, start: () => undefined, main: () => undefined, lenders: [], forkable: false, resetCopies: undefined, spoiled: false, used: false }
}
/** The kernel uses the buffer of a saved program again. This one held something secret. */
function primed(): void {
  const bytes = new Uint8Array(PAGE * 64).fill(SECRET)
  forget({ proc: new Task(1, 1), bytes, ranges: [], pages: 0, arena: 0, shared: false })
}
/** The bytes that go into the memory of whoever continues, if there are any. */
function saved(image: Image, stackOnly: boolean): Uint8Array {
  primed()
  let snapshot: Snapshot
  try {
    snapshot = save(image, new Task(2, 2), stackOnly)
  } catch (error) {
    expect(error).toBeInstanceOf(RangeError)
    return new Uint8Array(0)
  }
  return snapshot.bytes.subarray(0, snapshot.ranges.reduce((sum, { from, end }) => sum + end - from, 0))
}

for (const [name, image, stackOnly] of [
  ["a size larger than the memory", imageOf(PAGES + 5, 4096, ARENA), false],
  ["a negative size", imageOf(-1, 4096, ARENA), false],
  ["a saved stack that ends outside the memory", imageOf(PAGES, 4096, PAGE * 8), true],
  ["a saved stack that ends before it begins", imageOf(PAGES, 4096, 0), true],
  ["a stack pointer outside the memory", imageOf(PAGES, PAGE * 9, ARENA), true],
] as const) test(`${name} shows nothing of another program`, () => expect(saved(image, stackOnly)).not.toContain(SECRET))

test("a program that tells the truth is saved whole", () => {
  expect(saved(imageOf(PAGES, 4096, ARENA + 64), false).length).toBe(PAGES * PAGE - 4096 + 128)
})

test("the buffer of a very large program is not kept", () => {
  const LARGE = 1 << 24
  forget({ proc: new Task(1, 1), bytes: new Uint8Array(LARGE), ranges: [], pages: 0, arena: 0, shared: false })
  expect(save(imageOf(PAGES, 4096, ARENA + 64), new Task(2, 2), false).bytes.length).toBeLessThan(LARGE)
})
