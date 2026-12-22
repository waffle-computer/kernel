/**
 * The one shared memory of the kernel: its process tables and pipe buffers, then the file store. It is no Wasm memory,
 * because WebKit has only eight fast ones for a page, and programs need them.
 */
import { LAB_SIZES, type Layout, layoutOf } from "../../files/src/shared/layout.ts"
import { KERNEL_BYTES, WORD_BYTES } from "./layout.ts"

/** Where the store's words begin. A constant, so that code for both tables can use fixed addresses. */
export const STORE_BASE = KERNEL_BYTES / WORD_BYTES

/** Only the number of cached pages may differ, and it moves nothing but `page`. */
export function storeLayout(pages = LAB_SIZES.pages): Layout {
  return layoutOf({ ...LAB_SIZES, pages }, STORE_BASE)
}
export const newMemory = (at: Layout): SharedArrayBuffer => new SharedArrayBuffer(KERNEL_BYTES + at.bytes)
