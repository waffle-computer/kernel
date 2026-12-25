/**
 * The copies between the window of a lane and the room that the core in Rust works on, see `lane-core.ts`. What a call names has
 * the same place in both.
 */
import { WINDOW_BYTES } from "./layout.ts"
import { Kind, type Part, type Shape } from "./shapes.ts"

export type Args = readonly (number | bigint)[]
/** The same bytes twice, because single words are copied faster than parts of an array are made. */
export interface Bytes {
  readonly bytes: Uint8Array
  readonly words: Int32Array
}
/** What is done with the parts that a call names. */
export interface Copies {
  /** These are copied into the room. */
  readonly names: readonly Part[]
  /** These are cleared there instead. */
  readonly clears: readonly Part[]
  /** These are copied back. */
  readonly tells: readonly Part[]
}

/**
 * These tell all of it, or nothing when they fail. So what the program has there is not needed. It has just written it, and to
 * read it means to fetch it from another core of the processor, which costs more than the copy.
 */
const TELLS_ALL: ReadonlySet<string> = new Set([
  "fd_filestat_ext",
  "fd_filestat_get",
  "path_filestat_ext",
  "path_filestat_get",
])
/** Up to so many bytes are copied one after the other. */
const FEW_BYTES = 128
const WORD_BITS = 2
const TELLS: ReadonlySet<Kind> = new Set([Kind.Fixed, Kind.Output])
const NAMES: ReadonlySet<Kind> = new Set([Kind.Fixed, Kind.Output, Kind.Input])
const PAIRS: ReadonlySet<Kind> = new Set([Kind.Input, Kind.Output])

export const unsigned = (args: Args, i: number): number => (args[i] as number) >>> 0
export const bytesOf = (buffer: ArrayBufferLike, from: number): Bytes => ({
  // They throw when not all of it is there.
  bytes: new Uint8Array(buffer, from, WINDOW_BYTES),
  words: new Int32Array(buffer, from, WINDOW_BYTES >> WORD_BITS),
})
function copyFew(from: Bytes, to: Bytes, at: number, end: number): void {
  const isInWords = ((at | end) & 3) === 0
  const [source, target] = isInWords ? [from.words, to.words] : [from.bytes, to.bytes]
  const last = isInWords ? end >> WORD_BITS : end
  for (let i = isInWords ? at >> WORD_BITS : at; i < last; i++) target[i] = source[i]!
}
/** Where a part ends for these arguments. What is not inside is left out, and the module refuses such a call. */
function endOf({ kind, at, bytes }: Part, args: Args): number {
  const length = PAIRS.has(kind) ? unsigned(args, at + 1) * bytes : bytes
  return Math.min(unsigned(args, at) + length, WINDOW_BYTES)
}
/** Copies what these arguments lead to. */
function copy(from: Bytes, to: Bytes, parts: readonly Part[], args: Args): void {
  for (const part of parts) {
    const at = unsigned(args, part.at)
    const end = endOf(part, args)
    if (end - at > FEW_BYTES) to.bytes.set(from.bytes.subarray(at, end), at)
    else copyFew(from, to, at, end)
  }
}

export function copiesOf(call: string, { parts }: Shape): Copies {
  const tells = parts.filter(({ kind }) => TELLS.has(kind))
  const clears = TELLS_ALL.has(call) ? tells : []
  const names = parts.filter((part) => NAMES.has(part.kind) && !clears.includes(part))
  return { names, clears, tells }
}
export function copyIn({ names, clears }: Copies, window: Bytes, room: Bytes, args: Args): void {
  // First, because a program may name the same place twice.
  for (const part of clears) room.bytes.fill(0, unsigned(args, part.at), endOf(part, args))
  copy(window, room, names, args)
}
export function copyOut(
  { clears, tells }: Copies,
  room: Bytes,
  window: Bytes,
  args: Args,
  result: number,
): void {
  // There is only what was cleared.
  if (clears.length > 0 && result !== 0) return
  copy(room, window, tells, args)
}
