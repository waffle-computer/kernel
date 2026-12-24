/** The functions that the kernel adds to a program, with their types and names. */
import {
  Ask,
  CLEAR_BLOCK,
  ENTRY,
  GLOBAL_PREFIX,
  MAIN,
  type SizeCall,
  THREAD,
  THREAD_ENTRY,
} from "../first-memory.ts"
import { type Places, STEP, workBodies } from "../long-work.ts"
import {
  body,
  Cursor,
  get,
  I32,
  i32,
  Kind,
  Misc,
  name,
  Op,
  Section,
  Simd,
  u32,
  VOID,
} from "../wasm-code.ts"
import { type Code, replaceCode } from "./rewrite-code.ts"
import {
  type Changeable,
  exportedFunction,
  type Module,
  MUTABLE,
  PAGE_LIMIT,
} from "./wasm-module.ts"

export const NO_LOCALS = 0
const FUNCTION_TYPE = 0x60
const functionType = (from: readonly number[], to: readonly number[]): number[] =>
  [FUNCTION_TYPE].concat(u32(from.length), from, u32(to.length), to)
export const SIZE_TYPE = functionType([], [I32])
export const GROW_TYPE = functionType([I32], [I32])
export const CLEAR_TYPE = functionType([I32, I32], [])
export const WAKE_TYPE = functionType([I32, I32, I32], [I32])
const MOVE_TYPE = functionType([I32, I32, I32], [])
/** `memory.size`, counted in `pages`. */
export const sizeBody = (pages: number): Uint8Array =>
  body([NO_LOCALS, Op.GLOBAL_GET].concat(u32(pages), Op.END))
/** `memory.grow`, counted in `pages`. When the real memory is too small, the kernel is asked for more. */
export function growBody(pages: number, unary: number, table: number): Uint8Array {
  const DELTA = 0
  const WANTED = 1
  const refuse = [Op.IF, VOID, Op.I32_CONST].concat(i32(-1), Op.RETURN, Op.END)
  const current = [Op.GLOBAL_GET].concat(u32(pages))
  return body(
    [1, 1, I32].concat(
      // More than there can be.
      get(DELTA),
      Op.I32_CONST,
      i32(PAGE_LIMIT),
      Op.I32_GT_U,
      refuse,
      current,
      get(DELTA),
      Op.I32_ADD,
      Op.LOCAL_TEE,
      WANTED,
      Op.MEMORY_SIZE,
      0,
      Op.I32_GT_U,
      Op.IF,
      VOID,
      get(WANTED),
      Op.MEMORY_SIZE,
      0,
      Op.I32_SUB,
      Op.I32_CONST,
      Ask.GROW,
      Op.CALL_INDIRECT,
      u32(unary),
      u32(table),
      Op.I32_EQZ,
      refuse,
      Op.END,
      current,
      get(WANTED),
      Op.GLOBAL_SET,
      u32(pages),
      Op.END,
    ),
  )
}
/** Look for the first block that is not zero, and fill from there. A run has touched little, so most of it is only read. */
export function clearBody(): Uint8Array {
  const FROM = 0
  const TO = 1
  const ALIGN = 4
  const V128_BYTES = 16
  const block = Array.from({ length: CLEAR_BLOCK / V128_BYTES }, (_, i) =>
    get(FROM).concat(
      Op.SIMD,
      Simd.LOAD,
      ALIGN,
      u32(i * V128_BYTES),
      i > 0 ? [Op.SIMD, Simd.OR] : [],
    ),
  ).flat()
  return body(
    [NO_LOCALS].concat(
      Op.BLOCK,
      VOID,
      Op.LOOP,
      VOID,
      get(FROM),
      get(TO),
      Op.I32_GE_U,
      Op.IF,
      VOID,
      Op.RETURN,
      Op.END,
      block,
      Op.SIMD,
      Simd.ANY_TRUE,
      Op.BR_IF,
      1,
      get(FROM),
      Op.I32_CONST,
      i32(CLEAR_BLOCK),
      Op.I32_ADD,
      Op.LOCAL_SET,
      FROM,
      Op.BR,
      0,
      Op.END,
      Op.END,
      get(FROM),
      Op.I32_CONST,
      i32(0),
      get(TO),
      get(FROM),
      Op.I32_SUB,
      Op.MISC,
      Misc.MEMORY_FILL,
      0,
      Op.END,
    ),
  )
}
export const resetBody = (globals: readonly Changeable[], answer: readonly number[]): Uint8Array =>
  body(
    [NO_LOCALS].concat(
      answer,
      globals.flatMap(({ at, first }) => first.concat(Op.GLOBAL_SET, u32(at))),
      Op.END,
    ),
  )
/** New functions, with what goes into each section for them. */
interface Added {
  readonly types: number[][]
  readonly functions: number[][]
  readonly exports: number[][]
  readonly bodies: Uint8Array[]
}
/** All that a module gets. Each group of functions has the next free numbers. */
export class Additions {
  private readonly all: Added[] = []
  constructor(
    private readonly firstType: number,
    private readonly firstFunction: number,
  ) {}
  /** The number of the next type. */
  get type(): number {
    return this.firstType + this.of("types").length
  }
  /** The number of the next function. */
  get func(): number {
    return this.firstFunction + this.of("bodies").length
  }
  add(added: Added): void {
    this.all.push(added)
  }
  of<Which extends keyof Added>(which: Which): Added[Which] {
    return this.all.flatMap((each): (number[] | Uint8Array)[] => each[which]) as Added[Which]
  }
  /** `code` are the functions that the module has already. */
  putInto(module: Module, code: Code): void {
    module.append(Section.TYPE, ...this.of("types"))
    module.append(Section.FUNCTION, ...this.of("functions"))
    module.append(Section.EXPORT, ...this.of("exports"))
    replaceCode(module, code, this.of("bodies"))
  }
}
export const NUMBERS: ReadonlySet<number | undefined> = new Set([0x7f, 0x7e, 0x7d, 0x7c])
/**
 * Functions that answer each global, so that a check can compare them. An exported global would make the program slower.
 * JavaScript cannot read a vector, and never sees the same function in two instances.
 */
export function gettersOf(globals: readonly Changeable[], type: number, func: number): Added {
  return {
    types: globals.map((global) => functionType([], global.type)),
    functions: globals.map((_, i) => u32(type + i)),
    exports: globals.map((_, i) =>
      name(`${GLOBAL_PREFIX}${i}`).concat(Kind.FUNCTION, u32(func + i)),
    ),
    bodies: globals.map(({ at }) => body([NO_LOCALS, Op.GLOBAL_GET].concat(u32(at), Op.END))),
  }
}
/** Where the kernel enters a program: the export, the one that takes its place, and what it is given. */
interface Entry {
  readonly entry: string
  readonly instead: string
  readonly params: readonly number[]
}
export const FIRST_ENTRY: Entry = { entry: ENTRY, instead: MAIN, params: [] }
export const LATER_ENTRY: Entry = { entry: THREAD_ENTRY, instead: THREAD, params: [I32, I32] }
const NOTHING_ADDED: Added = { types: [], functions: [], exports: [], bodies: [] }
/**
 * An engine runs a start function while it makes the instance. Nothing could stop it there, or let others go on. So it
 * is called at the beginning of every run instead, by a function that calls the program's own `entry` next.
 */
export function afterStart(
  module: Module,
  { entry, instead, params }: Entry,
  type: number,
  func: number,
): Added {
  const start = module.part(Section.START)
  const next = start && exportedFunction(module, entry)
  if (next === undefined) return NOTHING_ADDED
  const first = new Cursor(module.source, start!.from).u32()
  const given = params.flatMap((_, at) => get(at))
  return {
    types: [functionType(params, [])],
    functions: [u32(type)],
    exports: [name(instead).concat(Kind.FUNCTION, u32(func))],
    bodies: [body([NO_LOCALS, Op.CALL].concat(u32(first), given, Op.CALL, u32(next), Op.END))],
  }
}
/** A global of the kernel's own, with its first value. */
export const counter = (first: readonly number[]): number[] => [I32, MUTABLE].concat(first, Op.END)
/** What a module gets that has long instructions. */
export function longWork(places: Places, type: number): Added & { readonly globals: Changeable[] } {
  return {
    globals: [{ at: places.left, type: [I32], first: [Op.I32_CONST].concat(i32(STEP)) }],
    types: [MOVE_TYPE],
    exports: [],
    functions: [places.unary, type, type, type, type, places.unary].map((each) => u32(each)),
    bodies: workBodies(places),
  }
}
/** Calls a function of the kernel, which is in `table`. Its arguments are on the stack. */
export const throughTable = (call: SizeCall, type: number, table: number): number[] =>
  [Op.I32_CONST, call, Op.CALL_INDIRECT].concat(u32(type), u32(table))
