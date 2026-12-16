import { EFAULT } from "../control/errno.js"
import { FilesystemError } from "../filesystem.js"
import { type MemoryViews } from "../memory-views.js"
import { Iovec } from "./layout.js"

/**
 * The guest buffers an iovec array names. The array's address and count are unsigned: a shared
 * memory past 2 GiB passes addresses that arrive as negative `i32`s. An array that does not fit
 * in memory is EFAULT.
 */
export function guestIovecs(memory: MemoryViews, ptr: number, count: number): Uint8Array[] {
  ptr >>>= 0
  count >>>= 0
  const view = memory.view()
  if (ptr + count * Iovec.Bytes > view.byteLength) throw new FilesystemError(EFAULT)
  if (count === 1)
    return [memory.range(view.getUint32(ptr, true), view.getUint32(ptr + Iovec.BufLen, true))]
  const out: Uint8Array[] = []
  for (let i = 0; i < count; i++) {
    const buf = view.getUint32(ptr + i * Iovec.Bytes, true)
    const len = view.getUint32(ptr + i * Iovec.Bytes + Iovec.BufLen, true)
    out.push(memory.range(buf, len))
  }
  return out
}

/**
 * {@link guestIovecs} for socket and stream I/O, which reports EFAULT as a result: every buffer,
 * the `out` length and the optional `flagsOut` must also lie in memory.
 */
export function checkedGuestIovecs(
  memory: MemoryViews,
  ptr: number,
  count: number,
  out: number,
  flagsOut?: number,
): Uint8Array[] | number {
  ptr >>>= 0
  count >>>= 0
  out >>>= 0
  const size = memory.bytes().length
  if (out + 4 > size || count * Iovec.Bytes > size - ptr || ptr > size) return EFAULT
  if (flagsOut !== undefined && (flagsOut >>> 0) + 2 > size) return EFAULT
  const view = memory.view()
  for (let i = 0; i < count; i++) {
    const at = view.getUint32(ptr + i * Iovec.Bytes, true)
    const length = view.getUint32(ptr + i * Iovec.Bytes + Iovec.BufLen, true)
    if (at + length > size) return EFAULT
  }
  return guestIovecs(memory, ptr, count)
}
