/** Programs that are in no system image, made of one that says its name. */
import type { Outsider } from "./cases.ts"

const CUSTOM_SECTION = 0
const LOW_BITS = 0x7f
const NEVER = "never comes back"
const SIZE = "size"
/** More than a Worker that runs programs checks by itself. */
const LARGE_BYTES = 200_000
const u32 = (value: number): number[] => (value > LOW_BITS ? [(value & LOW_BITS) | (LOW_BITS + 1)].concat(u32(value >>> 7)) : [value])

function section(name: string, size: number): Uint8Array {
  const text = new TextEncoder().encode(name)
  const inside = u32(text.length).concat(Array.from(text))
  const head = [CUSTOM_SECTION].concat(u32(inside.length + size), inside)
  const bytes = new Uint8Array(head.length + size)
  bytes.set(head)
  return bytes
}
export function outsider(plain: Uint8Array, { isLarge = false, neverChecked = false }: Outsider = {}): Uint8Array {
  const parts = [plain, section(SIZE, isLarge ? LARGE_BYTES : 1)].concat(neverChecked ? section(NEVER, 1) : [])
  const bytes = new Uint8Array(parts.reduce((sum, { length }) => sum + length, 0))
  let at = 0
  for (const part of parts) {
    bytes.set(part, at)
    at += part.length
  }
  return bytes
}
export const isNever = (source: Uint8Array): boolean => new TextDecoder().decode(source.slice(-NEVER.length - 1)).startsWith(NEVER)
