import { expect, setDefaultTimeout, test } from "bun:test"
import { CapturedMemoryKind, SPARSE_SNAPSHOT_PAGE_BYTES } from "../browser/worker/contracts.js"
import { PAGE_BYTES } from "../memory/wasm-pages.js"
import { capturePrivateSnapshot, seedArena } from "./fixtures/continuation-snapshot.js"
import { TEST_CAP_MS } from "./fixtures/relay-lanes.js"

setDefaultTimeout(TEST_CAP_MS)

const CHUNK = SPARSE_SNAPSHOT_PAGE_BYTES
const CHUNKS_PER_PAGE = PAGE_BYTES / CHUNK
/** Set alone, this byte is the sign bit of a word: zero to a float comparison. */
const SIGN_BYTE = 0x80
const FOUR_GIB = 2 ** 32

function sparseIndices(memory: WebAssembly.Memory): number[] {
  const captured = capturePrivateSnapshot(memory).snapshot.memory
  if (captured?.kind !== CapturedMemoryKind.SPARSE) throw new Error("expected a sparse snapshot")
  expect(captured.data.byteLength).toBe(captured.indices.length * CHUNK)
  return Array.from(captured.indices)
}

test("one non-zero byte anywhere in a chunk captures that chunk alone", () => {
  const memory = new WebAssembly.Memory({ initial: 1 })
  seedArena(memory)
  const bytes = new Uint8Array(memory.buffer)
  const missed: number[] = []
  for (let offset = 0; offset < CHUNK; offset++) {
    bytes[3 * CHUNK + offset] = SIGN_BYTE
    if (sparseIndices(memory).join() !== "0,3") missed.push(offset)
    bytes[3 * CHUNK + offset] = 0
  }
  expect(missed).toEqual([])
})

test("captures exactly the chunks in use, for every short pattern of chunks", () => {
  const free = 8
  // One memory for all patterns: every new one makes the engine reserve gigabytes and collect.
  const memory = new WebAssembly.Memory({ initial: 1 })
  seedArena(memory)
  const bytes = new Uint8Array(memory.buffer)
  for (let pattern = 0; pattern < 1 << free; pattern++) {
    const expected = [0]
    for (let bit = 0; bit < free; bit++) {
      const used = (pattern >> bit) & 1
      // The low chunks and the last one, so runs touch both ends of the memory.
      const chunk = bit === free - 1 ? CHUNKS_PER_PAGE - 1 : bit + 1
      bytes[chunk * CHUNK + CHUNK - 1] = used
      if (used) expected.push(chunk)
    }
    expect(sparseIndices(memory)).toEqual(expected)
  }
})

test("scans all of a 4 GiB memory", () => {
  const memory = new WebAssembly.Memory({ initial: FOUR_GIB / PAGE_BYTES })
  expect(memory.buffer.byteLength).toBe(FOUR_GIB)
  seedArena(memory)
  const chunks = [0, FOUR_GIB / 2 / CHUNK, FOUR_GIB / CHUNK - 1]
  for (const chunk of chunks) new Uint8Array(memory.buffer, chunk * CHUNK, CHUNK)[CHUNK - 1] = 1
  const { snapshot } = capturePrivateSnapshot(memory)
  const captured = snapshot.memory
  if (captured?.kind !== CapturedMemoryKind.SPARSE) throw new Error("expected a sparse snapshot")
  expect(captured.totalBytes).toBe(FOUR_GIB)
  expect(Array.from(captured.indices)).toEqual(chunks)
  const last = new Uint8Array(captured.data, 2 * CHUNK, CHUNK)
  expect(last[CHUNK - 1]).toBe(1)
})
