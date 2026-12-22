// Arguments and environment as one flat record: three counts, then NUL-terminated strings.
import type { StringBlock } from "../../abi/calls.ts"

const encoder = new TextEncoder()
const HEADER_BYTES = 3 * Int32Array.BYTES_PER_ELEMENT

export function packStrings(args: readonly string[], env: readonly string[]): Uint8Array {
  const join = (list: readonly string[]) => encoder.encode(list.map((value) => `${value}\0`).join(""))
  const first = join(args)
  const second = join(env)
  const record = new Uint8Array(HEADER_BYTES + first.length + second.length)
  new Int32Array(record.buffer, 0, 3).set([args.length, env.length, first.length])
  record.set(first, HEADER_BYTES)
  record.set(second, HEADER_BYTES + first.length)
  return record
}

/** The record is copied first, so its block can be freed. */
export function unpackStrings(record: Uint8Array): { args: StringBlock; env: StringBlock } {
  const own = record.slice()
  const [args, env, length] = new Int32Array(own.buffer, 0, 3) as unknown as readonly [number, number, number]
  const middle = HEADER_BYTES + length
  return {
    args: { bytes: own.subarray(HEADER_BYTES, middle), count: args },
    env: { bytes: own.subarray(middle), count: env },
  }
}
