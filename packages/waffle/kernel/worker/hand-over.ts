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

const STATE_BYTES = 2 * Float64Array.BYTES_PER_ELEMENT
/** What a process has in its Worker beside its memory: how its thread began. The number is 0 for its first thread. */
export function packState({ entry }: Task): Uint8Array {
  return new Uint8Array(new Float64Array([entry?.number ?? 0, entry?.argument ?? 0]).buffer)
}
/** Gives it to the process here, and answers the bytes after it. */
export function unpackState(data: Uint8Array, p: Task): Uint8Array {
  const { buffer } = data.slice(0, STATE_BYTES)
  const [number, argument] = new Float64Array(buffer) as unknown as [number, number]
  if (number > 0) p.entry = { number, argument }
  return data.subarray(STATE_BYTES)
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
