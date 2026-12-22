/**
 * The one shared memory of the kernel: its process tables and pipe buffers, then the file store. It is a Wasm memory
 * of fixed size, so that a Wasm module can work on it as well. TypeScript uses its buffer like any other.
 */
import { LAB_SIZES, type Layout, layoutOf } from "../../files/src/shared/layout.ts"
import { KERNEL_BYTES, WORD_BYTES } from "./layout.ts"

const WASM_PAGE = 65536
/** Where the store's words begin. A constant, so that code for both tables can use fixed addresses. */
export const STORE_BASE = KERNEL_BYTES / WORD_BYTES

/** Only the number of cached pages may differ, and it moves nothing but `page`. */
export function storeLayout(pages = LAB_SIZES.pages): Layout {
  return layoutOf({ ...LAB_SIZES, pages }, STORE_BASE)
}
const pagesOf = (at: Layout): number => Math.ceil((KERNEL_BYTES + at.bytes) / WASM_PAGE)
export function newMemory(at: Layout): WebAssembly.Memory {
  const pages = pagesOf(at)
  return new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true })
}
/** The same without a Wasm memory, of which an engine has only few fast ones. */
export const plainMemory = (at: Layout): { readonly buffer: SharedArrayBuffer } => ({ buffer: new SharedArrayBuffer(pagesOf(at) * WASM_PAGE) })
/** The type that `lib.dom` gives a memory's buffer does not say that it is shared. */
export const bufferOf = (memory: WebAssembly.Memory): SharedArrayBuffer => memory.buffer as unknown as SharedArrayBuffer
