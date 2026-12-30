/** What a process takes with it to another Worker, as bytes in the data area: its state there, its arguments and its environment. */
import type { StringBlock } from "../abi/calls.ts"
import type { Task } from "./task/task.ts"

const encoder = new TextEncoder()

export function block(strings: readonly string[]): StringBlock {
  let text = ""
  for (const string of strings) text += `${string}\0`
  return { bytes: encoder.encode(text), count: strings.length }
}
export function environment(env: Readonly<Record<string, string>>): readonly string[] {
  return Object.entries(env).map(([name, value]) => `${name}=${value}`)
}

/** Behind three numbers. A limit has 64 bits, more than fit into a number. */
const LIMITS_AT = 3 * Float64Array.BYTES_PER_ELEMENT
/** What a process has in its Worker beside its memory: how its thread began, its limits, and before them how many bytes that is. */
export function packState({ entry, limits }: Task): Uint8Array {
  const rows = Array.from(limits, ([which, [soft, hard]]) => [BigInt(which), soft, hard]).flat()
  const bytes = new Uint8Array(LIMITS_AT + rows.length * BigUint64Array.BYTES_PER_ELEMENT)
  new Float64Array(bytes.buffer).set([bytes.length, entry?.number ?? 0, entry?.argument ?? 0])
  new BigUint64Array(bytes.buffer, LIMITS_AT).set(rows)
  return bytes
}
/** Gives it to the process here, and answers the bytes after it. */
export function unpackState(data: Uint8Array, p: Task): Uint8Array {
  const length = new Float64Array(data.slice(0, Float64Array.BYTES_PER_ELEMENT).buffer)[0]!
  const { buffer } = data.slice(0, length)
  const [, number, argument] = new Float64Array(buffer) as unknown as [number, number, number]
  if (number > 0) p.entry = { number, argument }
  const rows = new BigUint64Array(buffer, LIMITS_AT)
  for (let at = 0; at < rows.length; at += 3)
    p.limits.set(Number(rows[at]!), [rows[at + 1]!, rows[at + 2]!])
  return data.subarray(length)
}
/**
 * Argument and environment strings for another Worker: two counts, two lengths, then the bytes. Behind them is the path that the
 * program was started by, for a Worker that tells others of it.
 */
export function pack(argv: StringBlock, environ: StringBlock, path = ""): Uint8Array {
  const head = new Int32Array([argv.count, argv.bytes.length, environ.count, environ.bytes.length])
  const pathAt = head.byteLength + argv.bytes.length + environ.bytes.length
  const record = new Uint8Array(pathAt + path.length)
  record.set(new Uint8Array(head.buffer))
  record.set(argv.bytes, head.byteLength)
  record.set(environ.bytes, head.byteLength + argv.bytes.length)
  for (let i = 0; i < path.length; i++) record[pathAt + i] = path.charCodeAt(i)
  return record
}
export function unpack(data: Uint8Array): [StringBlock, StringBlock, Uint8Array] {
  const bytes = data.slice()
  const [argc, argBytes, envc, envBytes] = new Int32Array(bytes.buffer, 0, 4) as unknown as [
    number,
    number,
    number,
    number,
  ]
  const from = 4 * Int32Array.BYTES_PER_ELEMENT
  return [
    { count: argc, bytes: bytes.subarray(from, from + argBytes) },
    { count: envc, bytes: bytes.subarray(from + argBytes, from + argBytes + envBytes) },
    bytes.subarray(from + argBytes + envBytes),
  ]
}
