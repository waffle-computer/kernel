import { StoreNotes, type NotedProgram } from "../../../kernel/shared-memory/exchange/contract.ts"
import { PAGE_BYTES } from "../../../memory/wasm-pages.ts"
import { Guest } from "../../../kernel/abi/guest.ts"
import { exchangeLoader } from "../../../kernel/shared-memory/exchange/loader.ts"
import type { Mapping } from "../../../kernel/shared-memory/exchange/thread.ts"

const load = exchangeLoader()
export const bind = await load()

export const { piece, batch } = StoreNotes
export const page = PAGE_BYTES
export const turn = 7
export const first = page + StoreNotes.header
const end = first + StoreNotes.bytes + StoreNotes.room * StoreNotes.rooms
export const copy = Math.ceil(end / page) * page

/** The address of a reserved room. */
export const roomAt = (room: number): number => first + StoreNotes.bytes + room * StoreNotes.room

export function programAt(address: number): NotedProgram {
  return {
    store_notes: new WebAssembly.Global({ value: "i32" }, address),
    note_turn: new WebAssembly.Global({ value: "i32", mutable: true }, 2),
  }
}

export function fileOf(bytes = page, before = 0n) {
  const count = bytes / piece
  const buffer = new SharedArrayBuffer(bytes + count * BigUint64Array.BYTES_PER_ELEMENT)
  const clock = new BigUint64Array(new SharedArrayBuffer(BigUint64Array.BYTES_PER_ELEMENT))
  clock[0] = before
  return {
    buffer,
    data: new Uint8Array(buffer, 0, bytes),
    marks: new BigUint64Array(buffer, bytes),
    get brings() {
      return Atomics.load(clock, 0)
    },
    raise() {
      return Atomics.add(clock, 0, 1n) + 1n
    },
  }
}

export function scene(bytes = page, at = copy, base = first) {
  const twin = at + bytes
  const pages = (twin + bytes) / page
  const memory = new WebAssembly.Memory({ initial: pages, maximum: pages + 1, shared: true })
  const guest = new Guest()
  const size = { words: new Int32Array(new SharedArrayBuffer(4)), at: 0 }
  size.words[0] = pages
  guest.bind(memory, size)
  const program = programAt(base)
  const room = base + StoreNotes.bytes + (StoreNotes.rooms - 1) * StoreNotes.room
  const run = bind(guest, { program, room })
  const state = { seen: 0n, brought: turn, alone: false }
  const map: Mapping = { copy: at, twin, bytes, ...state }
  const notes = new Uint32Array(
    memory.buffer,
    base,
    StoreNotes.bytes / Uint32Array.BYTES_PER_ELEMENT,
  )
  run.setTurn(turn)
  return {
    run,
    map,
    guest,
    size,
    program,
    room,
    notes,
    data: guest.bytes,
    twin,
    file: fileOf(bytes),
  }
}
