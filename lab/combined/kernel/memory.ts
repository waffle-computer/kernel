/**
 * The one shared memory of the kernel: its process tables and pipe buffers, then the file store. It is a Wasm memory
 * of fixed size, so that a Wasm module can work on it as well. TypeScript uses its buffer like any other.
 */
import { LAB_SIZES, type Layout, layoutOf } from "../../files/src/shared/layout.ts"
import { KERNEL_BYTES, WORD_BYTES } from "./layout.ts"

const WASM_PAGE = 65536
/** Where the store's words begin. A constant, so that code for both tables can use fixed addresses. */
export const STORE_BASE = KERNEL_BYTES / WORD_BYTES

/**
 * How many pages are cached, and how many rows for files are in memory, may differ, also between two visits. A program
 * that has the places of the tables as constants knows only the usual ones.
 */
export function storeLayout(pages = LAB_SIZES.pages, rows = LAB_SIZES.inodes): Layout {
  return layoutOf({ ...LAB_SIZES, pages, inodes: rows, dentries: rows * 2 }, STORE_BASE)
}
export function newMemory(at: Layout): WebAssembly.Memory {
  const pages = Math.ceil((KERNEL_BYTES + at.bytes) / WASM_PAGE)
  return new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true })
}
/** The type that `lib.dom` gives a memory's buffer does not say that it is shared. */
export const bufferOf = (memory: WebAssembly.Memory): SharedArrayBuffer => memory.buffer as unknown as SharedArrayBuffer
