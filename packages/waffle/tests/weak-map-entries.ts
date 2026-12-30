import { read, type Pointer } from "bun:ffi"
import { jscDescribe } from "bun:jsc"

/**
 * Where JSC has what is read here. A Bun that lays it out in another way fails the case of a held key in
 * `precise-retainers.test.ts`.
 */
const CELL_TYPE = 5
const MAP_BUCKETS = 16
const MAP_CAPACITY = 24
const BUCKET_BYTES = 16
const BUCKET_VALUE = 8

const typeAt = (address: number): number => read.u8(address as Pointer, CELL_TYPE)
/** `WeakMap.prototype` has the same class name in a snapshot, but not the same type. */
const WEAK_MAP_TYPE = typeAt(Number(/0x[0-9a-f]+/.exec(jscDescribe(new WeakMap()))![0]))

/** Where an entry's key and value are. For what is no object one of them is a number that is no address of a cell. */
export interface WeakMapEntry {
  readonly key: number
  readonly value: number
}

/**
 * The entries of the `WeakMap` at this address. A heap snapshot leaves them out and JavaScript cannot list them, so this reads
 * the engine's memory. Only for a map that something holds, in the same turn in which its address was found.
 */
export function weakMapEntries(address: number): WeakMapEntry[] {
  if (typeAt(address) !== WEAK_MAP_TYPE) return []
  const buckets = read.ptr(address as Pointer, MAP_BUCKETS) as Pointer
  const capacity = read.u32(address as Pointer, MAP_CAPACITY)
  return Array.from({ length: capacity }, (_, at) => ({
    key: read.ptr(buckets, at * BUCKET_BYTES),
    value: read.ptr(buckets, at * BUCKET_BYTES + BUCKET_VALUE),
  }))
}
