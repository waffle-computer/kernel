// What a packed program needs from its host: the memory that it imports, and the answers to what it
// asks through its own table. The runtime's names for this are in `kernel/worker/first-memory.ts`,
// which Node can't load without a build because it has enums.
import { isPacked } from "../packages/waffle/kernel/worker/prepare/packed-end.ts"
import * as wasmFormat from "../packages/waffle/memory/wasm-format.ts"
import { wasmImports, type WasmLimits } from "./wasm-function-imports.ts"

/** The table's export, and the places in it: `Ask` of the runtime. */
export const ASK_TABLE = "__waffle_ask"
export const AskPlace = { PAUSE: 0, GROW: 1 } as const

/** `(func (export "f") (param i32) (result i32) (call $p (local.get 0)))`, with `p` from `g`. */
const FORWARD = new WebAssembly.Module(
  Uint8Array.from(
    [
      [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
      [0x01, 0x06, 0x01, 0x60, 0x01, 0x7f, 0x01, 0x7f],
      [0x02, 0x07, 0x01, 0x01, 0x67, 0x01, 0x70, 0x00, 0x00],
      [0x03, 0x02, 0x01, 0x00],
      [0x07, 0x05, 0x01, 0x01, 0x66, 0x00, 0x01],
      [0x0a, 0x08, 0x01, 0x06, 0x00, 0x20, 0x00, 0x10, 0x00, 0x0b],
    ].flat(),
  ),
)

/** Only a Wasm function can be in a table. */
const inTable = (answer: (count: number) => number): unknown =>
  new WebAssembly.Instance(FORWARD, { g: { p: answer } }).exports.f

/**
 * The memory that a host has to give a packed program as `env.memory`, as large as the program says.
 * Undefined for one with a memory that threads share, and for every program that is not packed.
 */
export function memoryForProgram(bytes: Uint8Array): WebAssembly.Memory | undefined {
  const limits = isPacked(bytes) ? memoryLimits(bytes) : undefined
  if (!limits || limits.isShared) return undefined
  const { initial, maximum } = limits
  return new WebAssembly.Memory(maximum === undefined ? { initial } : { initial, maximum })
}

/** Those of the memory that a program imports. */
export const memoryLimits = (bytes: Uint8Array): WasmLimits | undefined =>
  wasmImports(bytes, wasmFormat).find(({ limits }) => limits)?.limits

/** The command never pauses, because nobody else waits for its host, and it gets the memory there is. */
export function answerProgram(ask: WebAssembly.Table, memory: WebAssembly.Memory): void {
  ask.set(
    AskPlace.PAUSE,
    inTable(() => 0),
  )
  ask.set(
    AskPlace.GROW,
    inTable((missing) => grown(memory, missing)),
  )
}

/** 0 when there is no room. */
function grown(memory: WebAssembly.Memory, missing: number): number {
  try {
    memory.grow(missing)
    return 1
  } catch {
    return 0
  }
}
