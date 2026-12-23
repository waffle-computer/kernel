/**
 * Instructions that move many bytes at once.
 *
 * One `memory.fill` can write 4 GiB, which takes longer than half a second, and no check comes before it is through. So
 * such an instruction takes what it moves off the countdown, and a long fill or copy is done in pieces with a check after
 * each. A handler that runs in between finds the memory half done, as on Linux, where a signal can come in the middle of a
 * string instruction.
 *
 * This is the work of a few functions that come before the module's own ones, so that those keep their order and stay the
 * last. An instruction with a small constant length stays as it is. For any other length a compiler has a local, so the
 * test for a small one comes right before the instruction: a call for each of the many short moves of a program is slow.
 *
 * `crates/wafflify/src/interrupt/bulk.rs` writes the same bytes.
 */
import { WASM_BLOCK_VOID, WasmMisc, WasmOp as Op, WasmValType } from "../memory/wasm-format.ts"
import { Writer } from "./binary.ts"

/** The functions, in their order. */
export const Helper = {
  /** Takes the bytes on the stack off the countdown, and leaves them there. */
  Count: 0,
  /** The same for entries of a table. */
  CountEntries: 1,
  Fill: 2,
  Copy: 3,
} as const
export type Helper = (typeof Helper)[keyof typeof Helper]
/** The helpers of a module without a memory, where nothing can fill or copy one. They take one i32 and answer it. */
export const WITHOUT_MEMORY = 2
const WITH_MEMORY = 4

/** How many bytes count as much as one loop turn, as a power of two. */
const BYTES_SHIFT = 8
/** What is done in one piece. At the usual interval the check after it asks the host. */
const PIECE = 1 << 20
/** A length up to this is not counted. A loop of such instructions is stopped by its own check. */
const UNCOUNTED = 1024
/** An entry of a table takes an engine about as long as so many bytes, as a power of two. */
const ENTRY_SHIFT = 6

/** Parameters of a fill or a copy, and the local that holds the length of one piece. */
const TO = 0
const VALUE = 1
const FROM = 1
const LENGTH = 2
const PIECE_NOW = 3

/** Instructions that only these functions use. */
const Unsigned = {
  Load8: 0x2d,
  Less: 0x49,
  Greater: 0x4b,
  LessOrEqual: 0x4d,
  GreaterOrEqual: 0x4f,
  ShiftLeft: 0x74,
  ShiftRight: 0x76,
} as const

const FILL: readonly number[] = [Op.PrefixMisc, WasmMisc.MemoryFill, 0]
const COPY: readonly number[] = [Op.PrefixMisc, WasmMisc.MemoryCopy, 0, 0]

/** What stands in for an instruction, or before it. */
interface Moved {
  readonly helper: Helper
  /** Whether it does what the instruction does. The others only count, and the instruction follows. */
  readonly replaces: boolean
}
const MOVED: ReadonlyMap<number, Moved> = new Map([
  [WasmMisc.MemoryFill, { helper: Helper.Fill, replaces: true }],
  [WasmMisc.MemoryCopy, { helper: Helper.Copy, replaces: true }],
  // A segment is not longer than the program, and an engine limits its tables.
  [WasmMisc.MemoryInit, { helper: Helper.Count, replaces: false }],
  [WasmMisc.TableInit, { helper: Helper.CountEntries, replaces: false }],
  [WasmMisc.TableCopy, { helper: Helper.CountEntries, replaces: false }],
  [WasmMisc.TableGrow, { helper: Helper.CountEntries, replaces: false }],
  [WasmMisc.TableFill, { helper: Helper.CountEntries, replaces: false }],
])
export const helperFor = (sub: number): Moved | undefined => MOVED.get(sub)

/**
 * What the instruction before a move says of its length: the length itself, or the local that it is in, which `inLocal`
 * makes a number below zero. A program has millions of them, so this is no object.
 */
export type Length = number
export const inLocal = (local: number): Length => ~local
export const isInLocal = (length: Length | undefined): length is Length =>
  length !== undefined && length < 0
/** Whether an instruction with this length is not counted. */
export function isUncounted(helper: Helper, length: Length | undefined): boolean {
  if (length === undefined || length < 0) return false
  return length <= (helper === Helper.CountEntries ? UNCOUNTED >> ENTRY_SHIFT : UNCOUNTED)
}
/**
 * What comes before a move whose length is in a local: it opens an `if` for a long one, to which the three operands go.
 * Its type is that of the helpers that move.
 */
export function ifLong(writer: Writer, length: Length, movesType: number): void {
  writer.byte(Op.LocalGet)
  writer.u32(~length)
  writer.byte(Op.I32Const)
  writer.i32(UNCOUNTED)
  writer.all(Unsigned.Greater, Op.If)
  writer.i32(movesType)
}
/** How many functions come before those of a module. */
export const helpersOf = (hasMemory: boolean): number => (hasMemory ? WITH_MEMORY : WITHOUT_MEMORY)

export interface HelperPlaces {
  /** The index of the first helper. */
  readonly first: number
  readonly countdown: number
  readonly interval: number
  readonly checkpoint: Uint8Array
  readonly hostCheck: Uint8Array
}

function written(write: (body: Writer) => void): Uint8Array {
  const body = new Writer()
  write(body)
  return body.finish()
}
/** The bodies of the first `count` helpers, without their sizes. */
export function helperBodies(places: HelperPlaces, count: number): readonly Uint8Array[] {
  const counting = [countBody(places), countEntriesBody(places)]
  if (count === WITHOUT_MEMORY) return counting
  return counting.concat(fillBody(places), copyBody(places))
}

/** The countdown never gets to zero by this: a checkpoint looks for zero after it has taken one off. */
const countBody = ({ countdown, interval, hostCheck }: HelperPlaces): Uint8Array =>
  written((body) => {
    const turns = [Op.LocalGet, 0, Op.I32Const, BYTES_SHIFT, Unsigned.ShiftRight]
    const global = (opcode: number): void => {
      body.byte(opcode)
      body.u32(countdown)
    }
    body.all(0, ...turns)
    global(Op.GlobalGet)
    body.all(Unsigned.GreaterOrEqual, Op.If, WASM_BLOCK_VOID, Op.I32Const)
    body.i32(interval)
    global(Op.GlobalSet)
    body.bytes(hostCheck)
    body.byte(Op.Else)
    global(Op.GlobalGet)
    body.all(...turns, Op.I32Sub)
    global(Op.GlobalSet)
    body.all(Op.End, Op.LocalGet, 0, Op.End)
  })
const countEntriesBody = (places: HelperPlaces): Uint8Array =>
  written((body) => {
    body.all(0, Op.LocalGet, 0, Op.I32Const, ENTRY_SHIFT, Unsigned.ShiftLeft)
    call(body, places, Helper.Count)
    body.all(Op.Drop, Op.LocalGet, 0, Op.End)
  })
const fillBody = (places: HelperPlaces): Uint8Array =>
  written((body) => {
    body.all(1, 1, WasmValType.I32)
    atOnce(body, FILL)
    body.all(...refuseOutside(TO, FILL), Op.Loop, WASM_BLOCK_VOID)
    body.bytes(places.checkpoint)
    piece(body, places)
    body.all(Op.LocalGet, TO, Op.LocalGet, VALUE, Op.LocalGet, PIECE_NOW, ...FILL)
    body.all(...step(TO), ...AGAIN, Op.End)
  })
/** From the end when the target lies behind the source, so that no piece overwrites what a later one reads. */
const copyBody = (places: HelperPlaces): Uint8Array =>
  written((body) => {
    body.all(1, 1, WasmValType.I32)
    atOnce(body, COPY)
    body.all(...refuseOutside(TO, COPY), ...refuseOutside(FROM, COPY))
    body.all(Op.LocalGet, TO, Op.LocalGet, FROM, Unsigned.Greater, Op.If, WASM_BLOCK_VOID)
    body.all(Op.Loop, WASM_BLOCK_VOID)
    body.bytes(places.checkpoint)
    piece(body, places)
    for (const at of [TO, FROM]) {
      body.all(Op.LocalGet, at, Op.LocalGet, LENGTH, Op.I32Add)
      body.all(Op.LocalGet, PIECE_NOW, Op.I32Sub)
    }
    body.all(Op.LocalGet, PIECE_NOW, ...COPY, ...AGAIN, Op.Else)
    body.all(Op.Loop, WASM_BLOCK_VOID)
    body.bytes(places.checkpoint)
    piece(body, places)
    body.all(Op.LocalGet, TO, Op.LocalGet, FROM, Op.LocalGet, PIECE_NOW, ...COPY)
    body.all(...step(TO), ...step(FROM), ...AGAIN, Op.End, Op.End)
  })

const OPERANDS: readonly number[] = [Op.LocalGet, TO, Op.LocalGet, VALUE, Op.LocalGet, LENGTH]
/** Takes the piece off the length, and ends the loop when nothing is left. */
const AGAIN: readonly number[] = (
  [Op.LocalGet, LENGTH, Op.LocalGet, PIECE_NOW, Op.I32Sub] as number[]
).concat([Op.LocalTee, LENGTH, Op.BrIf, 0, Op.End])
/** Moves a local by the length of the piece. */
const step = (local: number): number[] =>
  ([Op.LocalGet, local, Op.LocalGet, PIECE_NOW, Op.I32Add] as number[]).concat(Op.LocalSet, local)
function call(body: Writer, { first }: HelperPlaces, helper: Helper): void {
  body.byte(Op.Call)
  body.u32(first + helper)
}
/** Leaves a short move to the instruction. It can have no bytes at all. */
function atOnce(body: Writer, instruction: readonly number[]): void {
  body.all(Op.LocalGet, LENGTH, Op.I32Const)
  body.i32(UNCOUNTED)
  body.all(Unsigned.LessOrEqual, Op.If, WASM_BLOCK_VOID)
  body.all(...OPERANDS, ...instruction, Op.Return, Op.End)
}
/** Sets `PIECE_NOW` to the length of the next piece, counted. */
function piece(body: Writer, places: HelperPlaces): void {
  for (let times = 0; times < 2; times++) {
    body.all(Op.LocalGet, LENGTH, Op.I32Const)
    body.i32(PIECE)
  }
  body.all(Unsigned.Less, Op.Select)
  call(body, places, Helper.Count)
  body.all(Op.LocalSet, PIECE_NOW)
}
/**
 * Traps, before anything is written, when the bytes from `at` on are not all in the memory. For a range that wraps around
 * the instruction itself does that, and for any other one a load of its last byte.
 */
function refuseOutside(at: number, instruction: readonly number[]): number[] {
  const last: number[] = [
    Op.LocalGet,
    at,
    Op.LocalGet,
    LENGTH,
    Op.I32Add,
    Op.I32Const,
    1,
    Op.I32Sub,
  ]
  const wraps: number[] = [Op.LocalGet, at, Unsigned.Less, Op.If, WASM_BLOCK_VOID]
  return last.concat(wraps, OPERANDS, instruction, Op.End, last, Unsigned.Load8, 0, 0, Op.Drop)
}
