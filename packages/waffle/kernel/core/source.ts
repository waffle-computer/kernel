/**
 * What the kernel knows of its core in Rust before somebody asks for it. The JavaScript that calls that core is here only as types.
 * A page and its Workers that don't ask for the core would load it for nothing, and their first prompt would come later.
 */
import type { CoreModules } from "./core.ts"
import type { loadModules } from "./load.ts"
import type { PageInRust } from "./page-in-rust.ts"

/** The file that a page loads, which `scripts/build-kernel.ts` makes. */
export const CORE_FILE = "kernel.wasm"
/** Gets `CORE_FILE`. A page and a process have different ways. */
export type BytesOf = (file: string) => Promise<BufferSource>

/** Whoever asks for the core brings its JavaScript along. `worker/core-from.ts` is what the Workers need for it. */
export interface CoreSource {
  readonly bytesOf: BytesOf
  readonly loadModules: typeof loadModules
  readonly PageInRust: typeof PageInRust
}
/** The bytes that everybody else works on. */
export const wordsOf = ({ tables }: CoreModules): SharedArrayBuffer =>
  tables.buffer as unknown as SharedArrayBuffer
