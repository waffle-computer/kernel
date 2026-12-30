import { execFileSync } from "node:child_process"
import { resolve } from "node:path"
import { StoreNotes, type NotedProgram } from "../../../kernel/shared-memory/exchange/contract.ts"
import { PAGE_BYTES } from "../../../memory/wasm-pages.ts"
import { Guest } from "../../../kernel/abi/guest.ts"
import { loadExchange } from "../../../kernel/shared-memory/exchange/exchange.ts"
import type { Mapping } from "../../../kernel/shared-memory/exchange/thread.ts"

const root = resolve(import.meta.dir, "../../../../..")
const manifest = "crates/kernel/exchange/Cargo.toml"
const binary = execFileSync("cargo", ["run", "--locked", "--quiet", "--manifest-path", manifest], {
  cwd: root,
})
export const wasm = new WebAssembly.Module(Uint8Array.from(binary))
export const bind = await loadExchange(async (file) => {
  if (file !== "exchange.wasm") throw new Error(file)
  return wasm
})

export const { piece, batch } = StoreNotes
export const page = PAGE_BYTES
export const turn = 7
export const first = page + StoreNotes.header
const end = first + StoreNotes.bytes + StoreNotes.room * StoreNotes.threads
export const copy = Math.ceil(end / page) * page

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
  const thread = StoreNotes.threads - 1
  const room = base + StoreNotes.bytes + thread * StoreNotes.room
  const run = bind(guest, { program, thread })
  const map: Mapping = { copy: at, twin, bytes, seen: 0n, brought: turn, alone: false }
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
