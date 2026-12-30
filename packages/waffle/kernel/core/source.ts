/**
 * What the kernel knows of its core in Rust before somebody asks for it. The JavaScript that calls that core is here only as types.
 * A page and its Workers that don't ask for the core would load it for nothing, and their first prompt would come later.
 */
import type { CoreModules } from "./core.ts"
import type { compileForLanes, loadModules } from "./load.ts"
import type { PageInRust } from "./page-in-rust.ts"

/** The file that a page loads, which `scripts/build-kernel.ts` makes. */
export const CORE_FILE = "kernel.wasm"
/** The small module for programs behind lanes, which a page loads with the first of them. */
export const LANES_FILE = "kernel-lanes.wasm"
/** A program Worker loads this only when a guest shares mapped files. */
export const EXCHANGE_FILE = "exchange.wasm"
/** Gets the bytes of one module. A page and a process have different ways. */
export type BytesOf = (file: string) => Promise<BufferSource>
/** Gets one of them compiled. */
export type ModuleOf = (file: string) => Promise<WebAssembly.Module>
/** A file that has come. What waits for the server is over then, and the compile takes as long as it takes. */
export interface Compiling {
  readonly module: Promise<WebAssembly.Module>
}
/** Gets the file at an address. `onPiece` is called for whatever comes of it. */
export type GetModule = (
  address: string,
  signal?: AbortSignal,
  onPiece?: () => void,
) => Promise<Compiling>

/** Whoever asks for the core brings its JavaScript along. `core-from.ts` is what the Workers need for it. */
export interface CoreSource {
  readonly addressOf: (file: string) => string
  readonly getModule: GetModule
  readonly loadModules: typeof loadModules
  readonly compileForLanes: typeof compileForLanes
  readonly PageInRust: typeof PageInRust
}
/** The bytes that everybody else works on. */
export const wordsOf = ({ tables }: CoreModules): SharedArrayBuffer =>
  tables.buffer as unknown as SharedArrayBuffer
