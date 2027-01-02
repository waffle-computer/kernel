/**
 * The copies between the window of a lane and the room that the core in Rust works on, see `core/lane-core.ts`. What a call names has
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
  "runtime_fs.fd_filestat_ext",
  "runtime_fs.path_filestat_ext",
  "wasi_snapshot_preview1.fd_filestat_get",
  "wasi_snapshot_preview1.path_filestat_get",
])
/**
 * What these parts lead to goes over the stage, between there and the window. So it never is in the room, and a copy of that would
 * write over what the call has told.
 */
const STAGED: ReadonlyMap<string, Kind> = new Map([
  ["runtime_fs.fd_statfs", Kind.Output],
  ["runtime_fs.path_statfs", Kind.Output],
  ["runtime_fs.sysinfo", Kind.Output],
  ["runtime_net.bind", Kind.Input],
  ["runtime_net.connect", Kind.Input],
  ["runtime_net.send", Kind.Input],
  ["runtime_net.sendmsg", Kind.Input],
  ["runtime_net.sendto", Kind.Input],
  ["runtime_net.setsockopt", Kind.Input],
  ["runtime_proc.tty_ioctl", Kind.Fixed],
])
const LENGTH_BYTES = 4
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
// A function for each kind of array: the engines make slow code for a loop that has met both.
function copyWords(from: Int32Array, to: Int32Array, at: number, end: number): void {
  for (let i = at; i < end; i++) to[i] = from[i]!
}
function copyBytes(from: Uint8Array, to: Uint8Array, at: number, end: number): void {
  for (let i = at; i < end; i++) to[i] = from[i]!
}
/** Both are unsigned. As a signed number, a far address would be one before the window. */
const areWords = (at: number, end: number): boolean => ((at | end) & 3) === 0
/** Where a part ends for these arguments. What is not inside is left out, and the module refuses such a call. */
function endOf({ kind, at, bytes, count }: Part, args: Args): number {
  const length = PAIRS.has(kind) ? unsigned(args, count) * bytes : bytes
  return Math.min(unsigned(args, at) + length, WINDOW_BYTES)
}
/** Copies what these arguments lead to. */
function copy(from: Bytes, to: Bytes, parts: readonly Part[], args: Args): void {
  for (const part of parts) {
    const at = unsigned(args, part.at)
    const end = endOf(part, args)
    if (end - at > FEW_BYTES) to.bytes.set(from.bytes.subarray(at, end), at)
    else if (areWords(at, end)) copyWords(from.words, to.words, at >>> WORD_BITS, end >>> WORD_BITS)
    else copyBytes(from.bytes, to.bytes, at, end)
  }
}
/** Only for parts of a few bytes. */
function clear({ bytes, words }: Bytes, parts: readonly Part[], args: Args): void {
  for (const part of parts) {
    const at = unsigned(args, part.at)
    const end = endOf(part, args)
    if (!areWords(at, end)) bytes.fill(0, at, end)
    else for (let i = at >>> WORD_BITS; i < end >>> WORD_BITS; i++) words[i] = 0
  }
}

/** Descriptors that a message takes along are numbers for the core, unlike its bytes and its address. */
const isStaged = (call: string, { kind, bytes }: Part): boolean =>
  kind === STAGED.get(call) && (kind !== Kind.Input || bytes === 1)
/** An address goes over the stage, and its length is in the room. */
const inRoom = (part: Part): Part =>
  part.kind === Kind.Sized
    ? { ...part, kind: Kind.Fixed, at: part.count, bytes: LENGTH_BYTES }
    : part
export function copiesOf(call: string, shape: Shape): Copies {
  const parts = shape.parts.filter((part) => !isStaged(call, part)).map(inRoom)
  const tells = parts.filter(({ kind }) => TELLS.has(kind))
  const clears = TELLS_ALL.has(call) ? tells : []
  const names = parts.filter((part) => NAMES.has(part.kind) && !clears.includes(part))
  return { names, clears, tells }
}
export function copyIn({ names, clears }: Copies, window: Bytes, room: Bytes, args: Args): void {
  // First, because a program may name the same place twice.
  clear(room, clears, args)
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
