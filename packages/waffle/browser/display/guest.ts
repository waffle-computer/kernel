import {
  DataViewConstructor,
  Uint8ArrayConstructor,
  wasmMemoryBuffer,
  wasmMemoryByteLength,
} from "../../proc/intrinsics.js"

const integer = Number.isInteger
export function guestSpan(
  memory: () => WebAssembly.Memory,
  ptr: number,
  length: number,
): Uint8Array {
  const target = memory()
  if (!integer(ptr) || !integer(length)) throw new RangeError("Invalid guest span")
  ptr >>>= 0
  length >>>= 0
  const size = wasmMemoryByteLength(target)
  if (ptr > size || length > size - ptr) throw new RangeError("Guest span outside memory")
  return new Uint8ArrayConstructor(wasmMemoryBuffer(target), ptr, length)
}
export function guestOutput(
  memory: () => WebAssembly.Memory,
  ptr: number,
  length: number,
): DataView {
  guestSpan(memory, ptr, length)
  return new DataViewConstructor(wasmMemoryBuffer(memory()), ptr >>> 0, length >>> 0)
}
