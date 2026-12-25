/**
 * One instruction can move 4 GiB, which takes longer than half a second, and a loop check counts it as nothing. So the
 * bytes that a program moves are counted down, and after every `STEP` of them the kernel is asked whether its turn is
 * over. A longer `memory.fill` or `memory.copy` is done in steps with that question after each.
 *
 * The question does not go through the loop check. That would let a signal handler run in the middle of the instruction,
 * and the copies that a fork continues in do not know the functions here.
 */
import { body, get, I32, i32, Misc, Op, u32, VOID } from "./wasm-code.ts"

/** What a program may move between two questions: about 0.1 ms. */
export const STEP = 1 << 20
/** An instruction with a constant that is not larger than this is left as it is. A loop of them is stopped by its loop check. */
export const MOST_UNCOUNTED = 1024

/** The new functions, in their order. */
export enum Work {
  /** Count the bytes on the stack, and leave them there. */
  COUNT = 0,
  FILL = 1,
  COPY = 2,
  LONG_FILL = 3,
  LONG_COPY = 4,
  /** The same as `COUNT` for entries of a table. */
  COUNT_ENTRIES = 5,
}
/** An entry of a table takes an engine about as long as so many bytes, as a power of two. */
export const ENTRY_SHIFT = 6
/**
 * So many entries all tables of a program have together. Filling a table is one instruction, and nothing can split it.
 * With so many entries it takes a few milliseconds. Each thread has the tables again, which takes `ENTRY_BYTES` for each.
 */
export const MOST_ENTRIES = 1 << 19
/** What an engine needs for a table without entries is not more than for so many. */
export const EMPTY_TABLE = 16
/** What one takes in the engine that needs most for it. */
export const ENTRY_BYTES = 40
export interface Places {
  /** The global that counts. */
  readonly left: number
  /** The number of the first new function. */
  readonly work: number
  readonly table: number
  /** Where in it the function is that asks. */
  readonly pause: number
  /** The type of a function that takes an i32 and answers one. */
  readonly unary: number
}

const [TO, VALUE, BYTES] = [0, 1, 2]
const FROM = VALUE
const STEP_NOW = 3
const ALL = [TO, VALUE, BYTES].flatMap(get)
const FILL = [Op.MISC, Misc.MEMORY_FILL, 0]
const COPY = [Op.MISC, Misc.MEMORY_COPY, 0, 0]
const ONE_LOCAL = [1, 1, I32]
const NO_LOCALS = [0]
const constant = (value: number): number[] => [Op.I32_CONST].concat(i32(value))
const set = (local: number, value: readonly number[]): number[] => value.concat(Op.LOCAL_SET, local)
const move = (local: number, op: Op): number[] => set(local, get(local).concat(get(STEP_NOW), op))

export function workBodies({ left, work, table, pause, unary }: Places): Uint8Array[] {
  const leftNow = [Op.GLOBAL_GET].concat(u32(left))
  const setLeft = (value: readonly number[]): number[] => value.concat(Op.GLOBAL_SET, u32(left))
  /** At least `STEP` bytes were moved since the last question. */
  const ask = (bytes: number): number[] =>
    get(bytes).concat(
      constant(STEP),
      Op.I32_OR,
      constant(pause),
      Op.CALL_INDIRECT,
      u32(unary),
      u32(table),
      Op.DROP,
    )
  const isTooMuch = (bytes: number): number[] => get(bytes).concat(leftNow, Op.I32_GE_U)
  const countDown = (bytes: number): number[] => setLeft(leftNow.concat(get(bytes), Op.I32_SUB))
  const short = (instruction: readonly number[], long: Work): Uint8Array =>
    body(
      NO_LOCALS.concat(
        isTooMuch(BYTES),
        Op.IF,
        VOID,
        ALL,
        Op.CALL,
        u32(work + long),
        Op.RETURN,
        Op.END,
        countDown(BYTES),
        ALL,
        instruction,
        Op.END,
      ),
    )
  const stepNow = set(
    STEP_NOW,
    get(BYTES).concat(constant(STEP), get(BYTES), constant(STEP), Op.I32_LT_U, Op.SELECT),
  )
  const again = ask(STEP_NOW).concat(get(BYTES), Op.BR_IF, 0)
  /** Nothing is written when the end is outside the memory. The instruction itself says so, and does nothing for 0 bytes. */
  const check = (at: number, instruction: readonly number[]): number[] => {
    const last = get(at).concat(get(BYTES), Op.I32_ADD, constant(1), Op.I32_SUB)
    return get(BYTES).concat(
      Op.I32_EQZ,
      last,
      get(at),
      Op.I32_LT_U,
      Op.I32_OR,
      Op.IF,
      VOID,
      ALL,
      instruction,
      Op.RETURN,
      Op.END,
      last,
      Op.I32_LOAD8_U,
      0,
      0,
      Op.DROP,
    )
  }
  const longFill = body(
    ONE_LOCAL.concat(
      check(TO, FILL),
      Op.LOOP,
      VOID,
      stepNow,
      get(TO),
      get(VALUE),
      get(STEP_NOW),
      FILL,
      move(TO, Op.I32_ADD),
      move(BYTES, Op.I32_SUB),
      again,
      Op.END,
      setLeft(constant(STEP)),
      Op.END,
    ),
  )
  /** From the end when the target lies behind the source, so that no step overwrites what a later one reads. */
  const longCopy = body(
    ONE_LOCAL.concat(
      check(TO, COPY),
      check(FROM, COPY),
      get(TO),
      get(FROM),
      Op.I32_GT_U,
      Op.IF,
      VOID,
      Op.LOOP,
      VOID,
      stepNow,
      move(BYTES, Op.I32_SUB),
      get(TO),
      get(BYTES),
      Op.I32_ADD,
      get(FROM),
      get(BYTES),
      Op.I32_ADD,
      get(STEP_NOW),
      COPY,
      again,
      Op.END,
      Op.ELSE,
      Op.LOOP,
      VOID,
      stepNow,
      get(TO),
      get(FROM),
      get(STEP_NOW),
      COPY,
      move(TO, Op.I32_ADD),
      move(FROM, Op.I32_ADD),
      move(BYTES, Op.I32_SUB),
      again,
      Op.END,
      Op.END,
      setLeft(constant(STEP)),
      Op.END,
    ),
  )
  const only = 0
  const count = body(
    NO_LOCALS.concat(
      isTooMuch(only),
      Op.IF,
      VOID,
      ask(only),
      setLeft(constant(STEP)),
      Op.ELSE,
      countDown(only),
      Op.END,
      get(only),
      Op.END,
    ),
  )
  const countEntries = body(
    NO_LOCALS.concat(
      get(only),
      constant(ENTRY_SHIFT),
      Op.I32_SHL,
      Op.CALL,
      u32(work + Work.COUNT),
      Op.DROP,
      get(only),
      Op.END,
    ),
  )
  return [
    count,
    short(FILL, Work.LONG_FILL),
    short(COPY, Work.LONG_COPY),
    longFill,
    longCopy,
    countEntries,
  ]
}

/** What stands in for a bulk instruction, or before it: a call of one of the new functions. */
export const INSTEAD: ReadonlyMap<number, Work> = new Map([
  [Misc.MEMORY_FILL, Work.FILL],
  [Misc.MEMORY_COPY, Work.COPY],
])
/** These cannot be split without knowing what they move, so they are only counted. */
export const COUNTED: ReadonlyMap<number, Work> = new Map(
  [[Misc.MEMORY_INIT, Work.COUNT]].concat(
    [Misc.TABLE_INIT, Misc.TABLE_COPY, Misc.TABLE_GROW, Misc.TABLE_FILL].map((sub) => [
      sub,
      Work.COUNT_ENTRIES,
    ]),
  ) as [number, Work][],
)
