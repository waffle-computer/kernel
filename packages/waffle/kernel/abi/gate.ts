import { guarded } from "./module-shape.ts"
import { BLOCK } from "./calls.ts"

/** What the plain part of an import answers when the part that may wait has to go on. */
export const SLOW = -0x10002

export const I32 = 0x7f
export const EXTERNREF = 0x6f
export const LOCAL_GET = 0x20
export const LOCAL_TEE = 0x22
export const CALL = 0x10
export const END = 0x0b
export const RETURN = 0x0f
const PLAIN = 0
const SUSPENDING = 1
const KEEP = 2
export type Bytes = readonly number[]

export function signed(value: number): number[] {
  const bytes: number[] = []
  for (;;) {
    const byte = value & 0x7f
    value >>= 7
    const done = (value === 0 && !(byte & 0x40)) || (value === -1 && (byte & 0x40) !== 0)
    bytes.push(done ? byte : byte | 0x80)
    if (done) return bytes
  }
}
export function unsigned(value: number): number[] {
  const bytes: number[] = []
  for (; value >= 0x80; value >>>= 7) bytes.push((value & 0x7f) | 0x80)
  return bytes.concat(value)
}
export const section = (id: number, body: Bytes): number[] =>
  [id].concat(unsigned(body.length), body)
export const listed = (items: readonly Bytes[]): number[] =>
  unsigned(items.length).concat(items.flat())
export const typeOf = (params: Bytes, ...results: Bytes): number[] =>
  [0x60, params.length].concat(params, results.length, results)

const FUNCTION = 0
const GLOBAL = 3
const TAG = 4
/** From the module `g`, by a name of one letter. */
const imported = (name: string, kind: number, ...type: Bytes): number[] =>
  [1, 0x67, 1, name.charCodeAt(0), kind].concat(type)

/**
 * Where a call that broke down says why, see `guarded`. Each program has one of its own, because the host learns of its end only
 * a little later, and by then the next one may have broken down.
 */
export type Broken = WebAssembly.Global<"externref">
export const newBroken = (): Broken => new WebAssembly.Global({ value: "externref", mutable: true })
/** The tag that every exception of JavaScript has in Wasm. All browsers that can put a program's stack aside have it. */
export const JS_TAG = (WebAssembly as unknown as { readonly JSTag: WebAssembly.ImportValue }).JSTag

interface Border {
  /** The first is that of the function that the program calls. */
  readonly types: readonly Bytes[]
  /** The type of each function that it calls, by the names that they are imported with. */
  readonly calls: Readonly<Record<string, number>>
  /** Variables that it imports, before `broken`. */
  readonly globals?: readonly Bytes[]
  readonly locals?: Bytes
  /** Its instructions, without the last `end`. They leave one i32, which a function without a result drops. */
  readonly code: Bytes
}
/** A module with one function between a program and what it calls, `f`. */
function border({ types, calls, globals = [], locals = [], code }: Border): WebAssembly.Module {
  const functions = Object.entries(calls)
  const body = listed(locals.map((type) => [1, type])).concat(
    guarded(code, I32, [0x24, globals.length, 0x00]),
    END,
  )
  return new WebAssembly.Module(
    new Uint8Array(
      [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
        section(1, listed(types.concat([typeOf([EXTERNREF])]))),
        section(
          2,
          listed(
            functions
              .map(([name, type]): Bytes => imported(name, FUNCTION, type))
              .concat(globals, [
                imported("x", GLOBAL, EXTERNREF, 1),
                imported("t", TAG, 0, types.length),
              ]),
          ),
        ),
        section(3, [1, 0]),
        section(7, [1, 1, 0x66, 0, functions.length]),
        section(10, [1].concat(unsigned(body.length), body)),
      ),
    ),
  )
}
const enter = (
  module: WebAssembly.Module,
  broken: Broken,
  calls: WebAssembly.ModuleImports,
): WebAssembly.ImportValue =>
  new WebAssembly.Instance(module, { g: { ...calls, x: broken, t: JS_TAG } }).exports
    .f as WebAssembly.ImportValue

const I64 = 0x7e
const F64 = 0x7c
const WRAP = 0xa7
const TO_F64 = 0xb9
/** An argument of a program's import: its type there, its type in JavaScript, and how to get from one to the other. */
interface Argument {
  readonly type: number
  readonly inner: readonly number[]
  readonly change: readonly number[]
}
/**
 * One letter for each argument of a program's import. JavaScript gets an `I` as a BigInt, of an `n` only the low half, as
 * a number, an `f` as the nearest number, and an `x` not at all. A `d` is a number with a fraction.
 */
const ARGUMENTS: Readonly<Record<string, Argument>> = {
  i: { type: I32, inner: [I32], change: [] },
  d: { type: F64, inner: [F64], change: [] },
  I: { type: I64, inner: [I64], change: [] },
  n: { type: I64, inner: [I32], change: [WRAP] },
  f: { type: I64, inner: [F64], change: [TO_F64] },
  x: { type: I64, inner: [], change: [] },
}
export const typesOf = (signature: string): number[] =>
  Array.from(signature, (letter) => ARGUMENTS[letter]!.type)
export const innerOf = (signature: string): number[] =>
  Array.from(signature).flatMap((letter) => ARGUMENTS[letter]!.inner)
/** Push the arguments as the import behind wants them. */
export const argumentsOf = (signature: string): number[] =>
  Array.from(signature).flatMap((letter, i) =>
    ARGUMENTS[letter]!.inner.length === 0 ? [] : [LOCAL_GET, i].concat(ARGUMENTS[letter]!.change),
  )

/** The type of what a program calls. */
const answers = (params: Bytes, isVoid: boolean): number[] =>
  isVoid ? typeOf(params) : typeOf(params, I32)
function gateModule(signature: string, isVoid: boolean): WebAssembly.Module {
  const params = typesOf(signature)
  const inner = innerOf(signature)
  const result = params.length
  const args = argumentsOf(signature)
  return border({
    types: [answers(params, isVoid), typeOf(inner, I32), typeOf([], I32), typeOf(inner)],
    calls: { p: 1, s: 2, k: 3 },
    locals: [I32],
    code: args.concat(
      [CALL, PLAIN, LOCAL_TEE, result, 0x41],
      signed(SLOW),
      [0x47, 0x04, 0x40, LOCAL_GET, result, RETURN, END],
      args,
      [CALL, KEEP, CALL, SUSPENDING],
    ),
  })
}
const gates = new Map<string, WebAssembly.Module>()
type Call = (a: number, b: number, c: number, d: number, e: number) => number
/**
 * In front of a waiting import: `plain` is called first. Only when it answers `SLOW` does `keep` get the same arguments, and
 * the result is that of `wait`, which has none. `keep` is a function of its own because every call goes through `plain`: with an
 * inner function there that keeps the arguments, small reads took 2% longer in Firefox, though they never wait.
 * With `isVoid` the program's import has no result.
 */
export function gate(
  signature: string,
  plain: Call,
  keep: (...args: Parameters<Call>) => void,
  wait: WebAssembly.ImportValue,
  broken: Broken,
  isVoid = false,
): WebAssembly.ImportValue {
  const key = isVoid ? `${signature}-` : signature
  let module = gates.get(key)
  if (!module) gates.set(key, (module = gateModule(signature, isVoid)))
  return enter(module, broken, {
    p: plain as WebAssembly.ImportValue,
    s: wait,
    k: keep as WebAssembly.ImportValue,
  })
}

const REST = 1
const IS_OVER = 2

/**
 * A Wasm function around an import that is usually done at once. It counts calls down in a shared global. When they are
 * used up it asks `isOver`. If that is not 0, or the import answered `BLOCK`, it hands the answer to `rest`, the only
 * import here that may suspend. What `rest` returns is the result, or `BLOCK` to make the call again: only this function
 * still has all the arguments.
 *
 * Without the count, a loop of cheap calls would run until the next loop check, 4096 turns later. A call that costs as
 * much as many takes more from the global itself.
 */
function meterModule(signature: string): WebAssembly.Module {
  const params = typesOf(signature)
  const result = params.length
  const isBlock = [0x41].concat(signed(BLOCK), 0x46)
  return border({
    types: [
      typeOf(params, I32),
      typeOf([I32], I32),
      typeOf(innerOf(signature), I32),
      typeOf([], I32),
    ],
    calls: { p: 2, s: 1, o: 3 },
    globals: [imported("b", GLOBAL, I32, 1)],
    locals: [I32],
    code: [0x03, 0x40].concat(
      argumentsOf(signature),
      [CALL, PLAIN, 0x21, result],
      [0x23, 0, 0x41, 1, 0x6b, 0x24, 0],
      [LOCAL_GET, result],
      isBlock,
      [0x04, I32, 0x41, 1, 0x05],
      [0x23, 0, 0x41, 0, 0x4c, 0x04, I32, CALL, IS_OVER, 0x05, 0x41, 0, END, END, 0x04, 0x40],
      [LOCAL_GET, result, CALL, REST, LOCAL_TEE, result],
      isBlock,
      [0x0d, 1, END, END, LOCAL_GET, result],
    ),
  })
}
const meters = new Map<string, WebAssembly.Module>()

export function meter(
  signature: string,
  plain: WebAssembly.ImportValue,
  isOver: () => number,
  rest: WebAssembly.ImportValue,
  budget: WebAssembly.Global,
  broken: Broken,
): WebAssembly.ImportValue {
  let module = meters.get(signature)
  if (!module) meters.set(signature, (module = meterModule(signature)))
  return enter(module, broken, { p: plain, o: isOver, s: rest, b: budget })
}

const wrappers = new Map<string, WebAssembly.Module>()
const wrapperModule = (signature: string, isVoid: boolean): WebAssembly.Module =>
  border({
    types: [answers(typesOf(signature), isVoid), typeOf(innerOf(signature), I32)],
    calls: { p: 1 },
    code: argumentsOf(signature).concat(CALL, PLAIN),
  })
/**
 * An import that is done at once, or a function for a program's table, where only those of Wasm can be. `isVoid` as for `gate`.
 */
export function wrapped(
  signature: string,
  plain: WebAssembly.ImportValue,
  broken: Broken,
  isVoid = false,
): WebAssembly.ImportValue {
  const key = isVoid ? `${signature}-` : signature
  let module = wrappers.get(key)
  if (!module) wrappers.set(key, (module = wrapperModule(signature, isVoid)))
  return enter(module, broken, { p: plain })
}

const BLOCK_INSTRUCTION = 0x02
const IF = 0x04
const VOID = 0x40
const TRY_TABLE = 0x1f
const CATCH_ALL_REF = 3
const EXNREF = 0x69
const THROW_REF = 0x0a
const REF_NULL = 0xd0
const IS_NULL = 0xd1
const GLOBAL_GET = 0x23
const GLOBAL_SET = 0x24
const [WAIT, BACK, SUSPEND] = [0, 1, 2]
/**
 * Keep the owner on this Wasm stack. Other threads can run between resolution of a promise and
 * resumption, even on the way out through a guest catch. Restore before either can reach the guest.
 * An uncatchable trap goes straight to the host, which selects the owner at exit.
 */
export function suspended(call: WebAssembly.ImportValue, owner: WebAssembly.Global) {
  const imports = [
    imported("w", FUNCTION, WAIT),
    imported("r", FUNCTION, BACK),
    imported("t", GLOBAL, EXTERNREF, 1),
  ]
  const restore = [LOCAL_GET, 0, CALL, BACK]
  const body = [1, 1, EXTERNREF].concat(
    [GLOBAL_GET, 0, LOCAL_TEE, 0, IS_NULL, IF, VOID, CALL, WAIT, RETURN, END],
    [REF_NULL, EXTERNREF, GLOBAL_SET, 0],
    [BLOCK_INSTRUCTION, EXNREF, TRY_TABLE, I32, 1, CATCH_ALL_REF, 0, CALL, WAIT, END],
    restore,
    RETURN,
    END,
    restore,
    THROW_REF,
    END,
  )
  const module = new WebAssembly.Module(
    new Uint8Array(
      [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
        section(1, listed([typeOf([], I32), typeOf([EXTERNREF])])),
        section(2, listed(imports)),
        section(3, [1, WAIT]),
        section(7, [1, 1, 0x66, FUNCTION, SUSPEND]),
        section(10, listed([unsigned(body.length).concat(body)])),
      ),
    ),
  )
  const back = (enter: () => void) => enter()
  const g = { w: call, t: owner, r: back as WebAssembly.ImportValue }
  return new WebAssembly.Instance(module, { g }).exports.f as WebAssembly.ImportValue
}

const wides = new Map<string, WebAssembly.Module>()
function wideModule(signature: string, arity: number): WebAssembly.Module {
  const params = typesOf(signature)
  const inner = Array.from({ length: arity }, () => I32)
  return border({
    types: [typeOf(params, I32), typeOf(params), typeOf(inner, I32)],
    calls: { k: 1, p: 2 },
    code: argumentsOf(signature).concat(
      [CALL, 0],
      inner.flatMap((_, i) => [LOCAL_GET, i]),
      [CALL, 1],
    ),
  })
}
/**
 * In front of a waiting import that has more arguments than those take, or a 64-bit one: `keep` gets all of them
 * first, and `call` the first `arity`. A Wasm function, because no JavaScript may stand between a program and its wait.
 */
export function wide(
  signature: string,
  keep: (...args: never[]) => void,
  call: WebAssembly.ImportValue,
  arity: number,
  broken: Broken,
): WebAssembly.ImportValue {
  const key = `${signature}${arity}`
  let module = wides.get(key)
  if (!module) wides.set(key, (module = wideModule(signature, arity)))
  return enter(module, broken, { k: keep as WebAssembly.ImportValue, p: call })
}

const followers = new Map<string, WebAssembly.Module>()
function followModule(signature: string): WebAssembly.Module {
  const params = typesOf(signature)
  const result = params.length
  return border({
    types: [typeOf(params, I32), typeOf([], I32)],
    calls: { p: 0, s: 1 },
    locals: [I32],
    code: params
      .flatMap((_, i) => [LOCAL_GET, i])
      .concat(
        [CALL, PLAIN, LOCAL_TEE, result, 0x41],
        signed(SLOW),
        [0x47, 0x04, 0x40, LOCAL_GET, result, RETURN, END],
        [CALL, SUSPENDING],
      ),
  })
}
/** In front of an import in two parts: `first` gets all the arguments, and when it answers `SLOW` the result is that of `second`, which has none and may wait. */
export function follow(
  signature: string,
  first: WebAssembly.ImportValue,
  second: WebAssembly.ImportValue,
  broken: Broken,
): WebAssembly.ImportValue {
  let module = followers.get(signature)
  if (!module) followers.set(signature, (module = followModule(signature)))
  return enter(module, broken, { p: first, s: second })
}

const returners = new Map<string, WebAssembly.Module>()
function returnerModule(signature: string): WebAssembly.Module {
  const params = typesOf(signature)
  const result = params.length
  const [first, wait, back] = [0, 1, 2]
  const code = [1, 1, I32].concat(
    params.flatMap((_, i) => [LOCAL_GET, i]),
    [CALL, first, LOCAL_TEE, result, 0x41],
    signed(SLOW),
    [0x47, 0x04, 0x40, LOCAL_GET, result, RETURN, END, CALL, wait, CALL, back, END],
  )
  const types = [typeOf(params, I32), typeOf([], EXTERNREF), typeOf([EXTERNREF], I32)]
  const calls = ["f", "w", "b"].map((name, type) => imported(name, FUNCTION, type))
  return new WebAssembly.Module(
    new Uint8Array(
      [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
        section(1, listed(types)),
        section(2, listed(calls)),
        section(3, [1, 0]),
        section(7, [1, 1, 0x66, 0, calls.length]),
        section(10, [1].concat(unsigned(code.length), code)),
      ),
    ),
  )
}
/**
 * In front of a wait, for whoever has to put things in order when the program goes on. `first` gets all the arguments and answers
 * `SLOW` when there is something to wait for. Then the suspending function `wait` answers an object, and `back` gets that before
 * anything else runs on the program's stack: between the end of a wait and the program, others can run. The result is that of `back`.
 */
export function returning<T>(
  signature: string,
  first: WebAssembly.ImportValue,
  wait: WebAssembly.ImportValue,
  back: (waited: T) => number,
): WebAssembly.ImportValue {
  let module = returners.get(signature)
  if (!module) returners.set(signature, (module = returnerModule(signature)))
  return new WebAssembly.Instance(module, {
    g: { f: first, w: wait, b: back as unknown as WebAssembly.ImportValue },
  }).exports.f as WebAssembly.ImportValue
}

const FUNCREF = 0x70
const CALL_INDIRECT = 0x11
/** What an entrance calls: a program's `_start`, its signal dispatcher, and a thread that begins or goes on after a fork. */
export interface EntranceExports {
  readonly slot: WebAssembly.Table
  start(): void
  dispatch(): number
  thread(number: number, argument: number): void
  again(arena: number, number: number, argument: number): void
}
/**
 * Wasm functions that call whatever is in a table's only slot. They are made `promising` once, because
 * Firefox takes about 0.2 ms to do that and would otherwise do it for every program.
 */
export function entrance(): EntranceExports {
  const through = (type: number, args: readonly number[] = []): number[] =>
    [7 + args.length, 0].concat(args, [0x41, 0, CALL_INDIRECT, type, 0, 0x0b])
  const module = new WebAssembly.Module(
    new Uint8Array(
      [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
        section(1, [
          4,
          0x60,
          0,
          0,
          0x60,
          0,
          1,
          I32,
          0x60,
          2,
          I32,
          I32,
          0,
          0x60,
          3,
          I32,
          I32,
          I32,
          0,
        ]),
        section(3, [4, 0, 1, 2, 3]),
        section(4, [1, FUNCREF, 0, 1]),
        section(7, [5, 1, 0x74, 1, 0, 1, 0x73, 0, 0, 1, 0x64, 0, 1, 1, 0x68, 0, 2, 1, 0x61, 0, 3]),
        section(
          10,
          [4].concat(
            through(0),
            through(1),
            through(2, [LOCAL_GET, 0, LOCAL_GET, 1]),
            through(3, [LOCAL_GET, 0, LOCAL_GET, 1, LOCAL_GET, 2]),
          ),
        ),
      ),
    ),
  )
  const { t, s, d, h, a } = new WebAssembly.Instance(module).exports as unknown as {
    t: WebAssembly.Table
    s: EntranceExports["start"]
    d: EntranceExports["dispatch"]
    h: EntranceExports["thread"]
    a: EntranceExports["again"]
  }
  return { slot: t, start: s, dispatch: d, thread: h, again: a }
}
