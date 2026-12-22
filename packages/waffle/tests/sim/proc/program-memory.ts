import { ContinuationAbi } from "../../../interrupt/continuation-abi.js"
import { PAGE_BYTES } from "../../../memory/wasm-pages.js"

const { header, chunk, record, static_arena: arena } = ContinuationAbi
const FIRST_CHUNK = header.bytes
const TOP = FIRST_CHUNK + chunk.bytes + record.trailer_bytes
const GENERATION = 1
const CAPACITY = arena.bytes - header.bytes

/** Where the saved stack of the program is: it slept in `main`, with nothing to save. */
export const SNAPSHOT_CURSOR = {
  arena: 0,
  topChunk: FIRST_CHUNK,
  top: TOP,
  generation: GENERATION,
} as const

/** The program's own data follows the arena: its length, then its text. */
const DATA = arena.bytes

/** All the program remembers. */
export interface ProgramState {
  /** How many lines it has read. */
  lines: number
  /** How many times its signal handler ran. */
  signals: number
  /** Input after the last whole line. */
  rest: string
}

/** A memory as `browser/worker/capture.ts` would leave it, with `state` in it. */
export function memoryOf(state: ProgramState): ArrayBuffer {
  const memory = new ArrayBuffer(DATA + PAGE_BYTES)
  const view = new DataView(memory)
  view.setUint32(header.magic, ContinuationAbi.arena_magic, true)
  view.setUint32(header.abi_revision, ContinuationAbi.abi_revision, true)
  view.setUint32(header.generation, GENERATION, true)
  view.setUint32(header.first_chunk_base, FIRST_CHUNK, true)
  view.setUint32(header.first_chunk_capacity, CAPACITY, true)
  view.setUint32(header.top, TOP, true)
  view.setUint32(header.top_chunk_base, FIRST_CHUNK, true)
  view.setUint32(FIRST_CHUNK + chunk.capacity, CAPACITY, true)
  view.setUint32(TOP - record.trailer_bytes, 0, true)
  view.setUint32(TOP - Uint32Array.BYTES_PER_ELEMENT, record.globals_image_marker, true)
  const text = new TextEncoder().encode(JSON.stringify(state))
  view.setUint32(DATA, text.length, true)
  new Uint8Array(memory).set(text, DATA + Uint32Array.BYTES_PER_ELEMENT)
  return memory
}

export function stateIn(memory: ArrayBuffer): ProgramState {
  const length = new DataView(memory).getUint32(DATA, true)
  const text = new Uint8Array(memory, DATA + Uint32Array.BYTES_PER_ELEMENT, length)
  return JSON.parse(new TextDecoder().decode(text)) as ProgramState
}
