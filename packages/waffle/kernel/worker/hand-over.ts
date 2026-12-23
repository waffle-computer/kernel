/** What a process takes with it to another Worker, as bytes in the data area: its state there, its arguments and its environment. */
import { ofShared, toShared } from "../../store/clock.ts"
import type { StringBlock } from "../abi/calls.ts"
import type { Task } from "../core.ts"

const encoder = new TextEncoder()

export function block(strings: readonly string[]): StringBlock {
  let text = ""
  for (const string of strings) text += `${string}\0`
  return { bytes: encoder.encode(text), count: strings.length }
}
export function environment(env: Readonly<Record<string, string>>): readonly string[] {
  return Object.entries(env).map(([name, value]) => `${name}=${value}`)
}

/** What a process has in its Worker beside its memory: its alarm, how its thread began, its limits, and before them how many bytes that is. */
export function packState({ alarm, alarmEvery, entry, limits }: Task): Uint8Array {
  const rows = Array.from(limits, ([which, [soft, hard]]) => [which, soft, hard]).flat()
  const numbers = new Float64Array(
    [
      0,
      toShared(alarm),
      alarmEvery,
      entry?.number ?? 0,
      entry?.argument ?? 0,
    ].concat(rows),
  )
  numbers[0] = numbers.byteLength
  return new Uint8Array(numbers.buffer)
}
/** Gives it to the process here, and answers the bytes after it. */
export function unpackState(data: Uint8Array, p: Task): Uint8Array {
  const length = new Float64Array(data.slice(0, Float64Array.BYTES_PER_ELEMENT).buffer)[0]!
  const [, alarm, every, number, argument, ...rows] = new Float64Array(
    data.slice(0, length).buffer,
  ) as unknown as [number, number, number, number, number, ...number[]]
  p.alarm = ofShared(alarm)
  p.alarmEvery = every
  if (number > 0) p.entry = { number, argument }
  for (let at = 0; at < rows.length; at += 3)
    p.limits.set(rows[at]!, [rows[at + 1]!, rows[at + 2]!])
  return data.subarray(length)
}
/** Argument and environment strings for another Worker: two counts, two lengths, then the bytes. */
export function pack(argv: StringBlock, environ: StringBlock): Uint8Array {
  const head = new Int32Array([argv.count, argv.bytes.length, environ.count, environ.bytes.length])
  const record = new Uint8Array(head.byteLength + argv.bytes.length + environ.bytes.length)
  record.set(new Uint8Array(head.buffer))
  record.set(argv.bytes, head.byteLength)
  record.set(environ.bytes, head.byteLength + argv.bytes.length)
  return record
}
export function unpack(data: Uint8Array): [StringBlock, StringBlock] {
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
  ]
}
