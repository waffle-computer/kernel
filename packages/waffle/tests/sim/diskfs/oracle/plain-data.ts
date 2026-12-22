import { bytesEqual } from "../../../../vfs/bytes.js"

/**
 * A copy of plain data that shares nothing with `value`, however deep. A caller may reuse its
 * buffers, and the code under test may write to what it was given. One object that `value` holds
 * twice stays one object. Anything but data, such as a promise, is kept as it is.
 */
export function ownCopy<T>(value: T, copies = new Map<unknown, unknown>()): T {
  if (typeof value !== "object" || value === null) return value
  const known = copies.get(value)
  if (known !== undefined) return known as T
  if (value instanceof Uint8Array) return new Uint8Array(value) as T
  if (Array.isArray(value)) return copyArray(value, copies) as T
  if (Object.getPrototypeOf(value) !== Object.prototype) return value
  const copy: Record<string, unknown> = {}
  copies.set(value, copy)
  for (const [field, inner] of Object.entries(value)) copy[field] = ownCopy(inner, copies)
  return copy as T
}

function copyArray(value: readonly unknown[], copies: Map<unknown, unknown>): readonly unknown[] {
  const copy: unknown[] = []
  copies.set(value, copy)
  for (const item of value) copy.push(ownCopy(item, copies))
  return copy
}

/** Whether `done` has every field of `wanted` with the same value, whatever else it says. */
export function agrees(wanted: unknown, done: unknown): boolean {
  if (wanted instanceof Uint8Array) return done instanceof Uint8Array && bytesEqual(wanted, done)
  if (typeof wanted !== "object" || wanted === null) return wanted === done
  if (typeof done !== "object" || done === null) return false
  if (Array.isArray(wanted) && wanted.length !== (done as readonly unknown[]).length) return false
  const fields = done as Readonly<Record<string, unknown>>
  return Object.entries(wanted).every(([field, value]) => agrees(value, fields[field]))
}
