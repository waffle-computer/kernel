/**
 * What the page knows of the kernel's core before it starts. The JavaScript that calls the core is here only as types, so that importing
 * the package doesn't load it.
 */
import type { CoreModules } from "./core.ts"
import type { compileForLanes, loadModules } from "./load.ts"
import type { PageInRust } from "./page-in-rust.ts"

/** The file that a page loads, which `scripts/build-kernel.ts` makes. */
export const CORE_FILE = "kernel.wasm"
/** The small module for programs behind lanes, which a page loads with the first of them. */
export const LANES_FILE = "kernel-lanes.wasm"
/** Gets `CORE_FILE` or `LANES_FILE`. A page and a process have different ways. */
export type BytesOf = (file: string) => Promise<BufferSource>
/** Gets one of them compiled. */
export type ModuleOf = (file: string) => Promise<WebAssembly.Module>
/** A file that has come. What waits for the server is over then, and the compile takes as long as it takes. */
export interface Compiling {
  readonly module: Promise<WebAssembly.Module>
}
/** Gets the file at an address. `onPiece` is called for whatever comes of it, and `cache` is as for `fetch`. */
export type GetModule = (
  address: string,
  signal?: AbortSignal,
  onPiece?: () => void,
  cache?: RequestCache,
) => Promise<Compiling>

/** The page's side of the core, with its JavaScript. `core-from.ts` has what the Workers need. */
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
