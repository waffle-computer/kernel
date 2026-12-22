// Arguments and environment as one flat record: three counts, then NUL-terminated strings.
import type { StringBlock } from "../../abi/calls.ts"

const encoder = new TextEncoder()
const HEADER_BYTES = 3 * Int32Array.BYTES_PER_ELEMENT

export function packBlocks(args: StringBlock, env: StringBlock): Uint8Array {
  const record = new Uint8Array(HEADER_BYTES + args.bytes.length + env.bytes.length)
  new Int32Array(record.buffer, 0, 3).set([args.count, env.count, args.bytes.length])
  record.set(args.bytes, HEADER_BYTES)
  record.set(env.bytes, HEADER_BYTES + args.bytes.length)
  return record
}
export function packStrings(args: readonly string[], env: readonly string[]): Uint8Array {
  const join = (list: readonly string[]): StringBlock => ({ bytes: encoder.encode(list.map((value) => `${value}\0`).join("")), count: list.length })
  return packBlocks(join(args), join(env))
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
