/**
 * The one shared memory of the kernel: its process tables and pipe buffers, then the file store. It is a Wasm memory
 * of fixed size, so that a Wasm module can work on it as well. TypeScript uses its buffer like any other.
 */
import { LAB_SIZES, type Layout, layoutOf } from "../../files/src/shared/layout.ts"
import { AREAS_BYTES } from "../../core-rust/area.ts"
import { KERNEL_BYTES, WORD_BYTES } from "./layout.ts"

const WASM_PAGE = 65536
/** Where each Worker's Rust module has room for itself. */
export const AREAS_START = KERNEL_BYTES
const STORE_START = AREAS_START + AREAS_BYTES
/** Where the store's words begin. A constant, so that code for both tables can use fixed addresses. */
export const STORE_BASE = STORE_START / WORD_BYTES

/** Only the number of cached pages may differ, and it moves nothing but `page`. */
export function storeLayout(pages = LAB_SIZES.pages): Layout {
  return layoutOf({ ...LAB_SIZES, pages }, STORE_BASE)
}
export function newMemory(at: Layout): WebAssembly.Memory {
  const pages = Math.ceil((STORE_START + at.bytes) / WASM_PAGE)
  return new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true })
}
/** The same tables without a Wasm memory around them, to compare. Only TypeScript can use it. */
export function plainMemory(at: Layout): WebAssembly.Memory {
  const bytes = Math.ceil((STORE_START + at.bytes) / WASM_PAGE) * WASM_PAGE
  return { buffer: new SharedArrayBuffer(bytes) } as unknown as WebAssembly.Memory
}
/** The type that `lib.dom` gives a memory's buffer does not say that it is shared. */
export const bufferOf = (memory: WebAssembly.Memory): SharedArrayBuffer => memory.buffer as unknown as SharedArrayBuffer
