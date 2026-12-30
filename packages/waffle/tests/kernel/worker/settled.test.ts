/** Making an instance on a shared memory that another Worker makes larger at the same moment. */
import { expect, test } from "bun:test"
import { MAX_WORKERS } from "../../../kernel/tables/layout.ts"
import { onSharedMemory } from "../../../kernel/worker/settled.ts"
import { makeMemory } from "../../../kernel/worker/shared-images.ts"

const MOST_PAGES = 4
/** What the module below writes at the start of its memory whenever an instance is made. */
const BROUGHT = 7
const WRITTEN = 9
/** Imports the memory `e.m` with `makeMemory`'s maximum, and has one active piece of data: the byte `BROUGHT` at 0. */
const WITH_DATA = new WebAssembly.Module(
  // prettier-ignore
  new Uint8Array([
    0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
    2, 9, 1, 1, 0x65, 1, 0x6d, 2, 3, 1, MOST_PAGES + MAX_WORKERS,
    11, 7, 1, 0, 0x41, 0, 0x0b, 1, BROUGHT,
  ]),
)

/** Makes one while `during` happens. Answers how often it was made and how many pages the memory has then. */
function making(memory: WebAssembly.Memory, during: () => void) {
  let made = 0
  const make = (): void => {
    new WebAssembly.Instance(WITH_DATA, { e: { m: memory } })
    if (++made === 1) during()
  }
  onSharedMemory(memory, MOST_PAGES, make, () => memory.grow(1))
  return { made, pages: memory.grow(0) }
}

test("a memory that keeps its size gets nothing", () => {
  expect(making(makeMemory(1, MOST_PAGES), () => {})).toEqual({ made: 1, pages: 1 })
})
test("a memory that has grown meanwhile grows once more, which tells the instance its size", () => {
  const memory = makeMemory(1, MOST_PAGES)
  expect(making(memory, () => memory.grow(2))).toEqual({ made: 1, pages: 4 })
})
test("what another thread has written over the program's data stays", () => {
  const memory = makeMemory(1, MOST_PAGES)
  making(memory, () => {
    expect(new Uint8Array(memory.buffer)[0]).toBe(BROUGHT)
    new Uint8Array(memory.buffer)[0] = WRITTEN
    memory.grow(1)
  })
  expect(new Uint8Array(memory.buffer)[0]).toBe(WRITTEN)
})
test("every Worker can be making one when the program takes its last page", () => {
  const memory = makeMemory(1, MOST_PAGES)
  const begin = (left: number): void => {
    const during = left > 1 ? () => begin(left - 1) : () => memory.grow(MOST_PAGES - 1)
    making(memory, during)
  }
  begin(MAX_WORKERS)
  expect(memory.grow(0)).toBe(MOST_PAGES + MAX_WORKERS)
  // Who begins now misses no page that the program can use.
  expect(making(memory, () => {}).pages).toBe(MOST_PAGES + MAX_WORKERS)
})
