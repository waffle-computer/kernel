/**
 * A program that makes the same calls again and again. Real programs are Wasm, and what it costs an engine to go from Wasm to
 * JavaScript or to another module isn't what it costs JavaScript to call either, so whoever times a call lets this one make it.
 */
const Section = { TYPES: 1, IMPORTS: 2, FUNCTIONS: 3, EXPORTS: 7, CODE: 10 } as const
const Type = { I32: 0x7f, I64: 0x7e, V128: 0x7b } as const
type Type = (typeof Type)[keyof typeof Type]
const Op = {
  LOOP: 0x03,
  IF: 0x04,
  END: 0x0b,
  RETURN: 0x0f,
  BR_IF: 0x0d,
  CALL: 0x10,
  DROP: 0x1a,
  GET: 0x20,
  SET: 0x21,
  TEE: 0x22,
  I32_LOAD: 0x28,
  I32_STORE: 0x36,
  I32_CONST: 0x41,
  I64_CONST: 0x42,
  I32_LESS: 0x48,
  I32_SUB: 0x6b,
  VECTOR: 0xfd,
} as const
const EMPTY = 0x40
const FUNCTION = 0x60
const V128_LOAD = 0
const WORD_ALIGNED = 2
const NO_OFFSET = 0
const [IS_FUNCTION, IS_MEMORY] = [0, 2]
const HEADER = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]

function unsigned(value: number): number[] {
  const bytes: number[] = []
  for (; value > 0x7f; value >>>= 7) bytes.push((value & 0x7f) | 0x80)
  return bytes.concat(value)
}
function signed(value: bigint): number[] {
  const bytes: number[] = []
  for (;;) {
    const byte = Number(value & 0x7fn)
    value >>= 7n
    const isDone = value === (byte & 0x40 ? -1n : 0n)
    bytes.push(isDone ? byte : byte | 0x80)
    if (isDone) return bytes
  }
}
const listed = (items: readonly (readonly number[])[]): number[] =>
  unsigned(items.length).concat(items.flat())
const section = (id: number, items: readonly (readonly number[])[]): number[] => {
  const body = listed(items)
  return [id].concat(unsigned(body.length), body)
}
const named = (name: string): number[] =>
  unsigned(name.length).concat(Array.from(name, (letter) => letter.charCodeAt(0)))

/** A number is an i32 and a BigInt an i64. The other two are in the program's memory at that address. */
export type Argument = number | bigint | { readonly word: number } | { readonly vector: number }
export interface Made {
  readonly call: WebAssembly.ImportValue
  readonly args: readonly Argument[]
  /** How many i64 it returns behind its answer. */
  readonly more?: number
  /** Its answer is an errno, so all but 0 is a mistake. With `into` it is a number that goes there, or a mistake below 0. */
  readonly into?: number
}
function typeOf(argument: Argument): Type {
  if (typeof argument === "number" || typeof argument === "bigint")
    return typeof argument === "bigint" ? Type.I64 : Type.I32
  return "word" in argument ? Type.I32 : Type.V128
}
function pushed(argument: Argument): number[] {
  if (typeof argument === "bigint") return [Op.I64_CONST as number].concat(signed(argument))
  if (typeof argument === "number") return [Op.I32_CONST as number].concat(signed(BigInt(argument)))
  if ("word" in argument)
    return pushed(argument.word).concat([Op.I32_LOAD, WORD_ALIGNED, NO_OFFSET])
  return pushed(argument.vector).concat([Op.VECTOR, V128_LOAD, 0, NO_OFFSET])
}
/** The locals of the function. */
const [TIMES, ANSWER, LEFT] = [0, 1, 2]
/** Makes one call and returns its answer when that is a mistake. */
function oneCall({ args, more = 0, into }: Made, index: number): number[] {
  const isWrong = into === undefined ? [] : [Op.I32_CONST, 0, Op.I32_LESS]
  const kept =
    into === undefined
      ? []
      : pushed(into).concat([Op.GET, ANSWER, Op.I32_STORE, WORD_ALIGNED, NO_OFFSET])
  return args.flatMap(pushed).concat(
    [Op.CALL],
    unsigned(index),
    Array.from({ length: more }, () => Op.DROP),
    [Op.TEE, ANSWER],
    isWrong,
    [Op.IF, EMPTY, Op.GET, ANSWER, Op.RETURN, Op.END],
    kept,
  )
}
/** Does `body` until the number in a local is used up. */
const repeated = (local: number, body: readonly number[]): number[] =>
  [Op.LOOP, EMPTY].concat(
    body,
    [Op.GET, local, Op.I32_CONST, 1, Op.I32_SUB, Op.TEE, local],
    [Op.BR_IF, 0, Op.END],
  )

export interface Turns {
  readonly calls: readonly Made[]
  /** So many times at most, and then `after`, such as going back to the start of a file. */
  readonly most?: number
  readonly after?: readonly Made[]
}
/** A function that makes these calls, one after the other, so many times `most`. It answers 0, or the first mistake. */
export function callerOf(
  memory: WebAssembly.Memory,
  { calls, most = 1, after = [] }: Turns,
): (times: number) => number {
  const made = calls.concat(after)
  const types = made.map(({ args, more = 0 }) =>
    [FUNCTION].concat(
      listed(args.map((argument) => [typeOf(argument)])),
      listed(Array.from({ length: 1 + more }, (_, at) => [at === 0 ? Type.I32 : Type.I64])),
    ),
  )
  const imports = made.map((_, index) =>
    named("call").concat(named(String(index)), IS_FUNCTION, unsigned(index)),
  )
  const inner = repeated(LEFT, calls.flatMap(oneCall))
  const last = after.flatMap((call, index) => oneCall(call, calls.length + index))
  const code = [1, 2, Type.I32].concat(
    repeated(TIMES, pushed(most).concat([Op.SET, LEFT], inner, last)),
    [Op.I32_CONST, 0, Op.END],
  )
  const module = new WebAssembly.Module(
    new Uint8Array(
      HEADER.concat(
        section(Section.TYPES, types.concat([[FUNCTION, 1, Type.I32, 1, Type.I32]])),
        section(
          Section.IMPORTS,
          [named("of").concat(named("memory"), IS_MEMORY, 0, 0)].concat(imports),
        ),
        section(Section.FUNCTIONS, [unsigned(made.length)]),
        section(Section.EXPORTS, [named("run").concat(IS_FUNCTION, unsigned(made.length))]),
        section(Section.CODE, [unsigned(code.length).concat(code)]),
      ),
    ),
  )
  const call = Object.fromEntries(made.map((one, index) => [index, one.call]))
  const { exports } = new WebAssembly.Instance(module, { of: { memory }, call })
  return exports.run as (times: number) => number
}
