import { BLOCK } from "./calls.ts"

/** What the plain part of an import answers when the part that may wait has to go on. */
export const SLOW = -0x10002

const I32 = 0x7f
const LOCAL_GET = 0x20
const LOCAL_TEE = 0x22
const CALL = 0x10
const RETURN = 0x0f
const PLAIN = 0
const SUSPENDING = 1
const KEEP = 2

function signed(value: number): number[] {
  const bytes: number[] = []
  for (;;) {
    const byte = value & 0x7f
    value >>= 7
    const done = (value === 0 && !(byte & 0x40)) || (value === -1 && (byte & 0x40) !== 0)
    bytes.push(done ? byte : byte | 0x80)
    if (done) return bytes
  }
}
const section = (id: number, body: readonly number[]): number[] => [id, body.length].concat(body)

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
const isNarrowed = (signature: string): boolean => /[nfx]/.test(signature)
const typesOf = (signature: string): number[] =>
  Array.from(signature, (letter) => ARGUMENTS[letter]!.type)
const innerOf = (signature: string): number[] =>
  Array.from(signature).flatMap((letter) => ARGUMENTS[letter]!.inner)
/** Push the arguments as the import behind wants them. */
const argumentsOf = (signature: string): number[] =>
  Array.from(signature).flatMap((letter, i) =>
    ARGUMENTS[letter]!.inner.length === 0 ? [] : [LOCAL_GET, i].concat(ARGUMENTS[letter]!.change),
  )

function gateModule(signature: string, isVoid: boolean): WebAssembly.Module {
  const params = typesOf(signature)
  const inner = innerOf(signature)
  const result = params.length
  const args = argumentsOf(signature)
  const code = [1, 1, I32].concat(
    args,
    [CALL, PLAIN, LOCAL_TEE, result, 0x41],
    signed(SLOW),
    [0x47, 0x04, 0x40, LOCAL_GET, result, RETURN, 0x0b],
    args,
    // A return leaves behind what the program's type doesn't want.
    [CALL, KEEP, CALL, SUSPENDING, RETURN, 0x0b],
  )
  const types = [4, 0x60, params.length].concat(
    params,
    isVoid ? [0] : [1, I32],
    [0x60, inner.length],
    inner,
    [1, I32, 0x60, 0, 1, I32, 0x60, inner.length],
    inner,
    [0],
  )
  return new WebAssembly.Module(
    new Uint8Array(
      [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
        section(1, types),
        section(2, [3, 1, 0x67, 1, 0x70, 0, 1, 1, 0x67, 1, 0x73, 0, 2, 1, 0x67, 1, 0x6b, 0, 3]),
        section(3, [1, 0]),
        section(7, [1, 1, 0x66, 0, 3]),
        section(10, [1, code.length].concat(code)),
      ),
    ),
  )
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
  isVoid = false,
): WebAssembly.ImportValue {
  const key = isVoid ? `${signature}-` : signature
  let module = gates.get(key)
  if (!module) gates.set(key, (module = gateModule(signature, isVoid)))
  return new WebAssembly.Instance(module, {
    g: { p: plain as WebAssembly.ImportValue, s: wait, k: keep as WebAssembly.ImportValue },
  }).exports.f as WebAssembly.ImportValue
}

const REST = 1
const IS_OVER = 2
const MOST_BYTES = 0x7f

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
  const inner = innerOf(signature)
  const result = params.length
  const isBlock = [0x41].concat(signed(BLOCK), 0x46)
  const code = [1, 1, I32, 0x03, 0x40].concat(
    argumentsOf(signature),
    [CALL, PLAIN, 0x21, result],
    [0x23, 0, 0x41, 1, 0x6b, 0x24, 0],
    [LOCAL_GET, result],
    isBlock,
    [0x04, I32, 0x41, 1, 0x05],
    [0x23, 0, 0x41, 0, 0x4c, 0x04, I32, CALL, IS_OVER, 0x05, 0x41, 0, 0x0b, 0x0b, 0x04, 0x40],
    [LOCAL_GET, result, CALL, REST, LOCAL_TEE, result],
    isBlock,
    [0x0d, 1, 0x0b, 0x0b, LOCAL_GET, result, 0x0b],
  )
  if (code.length > MOST_BYTES)
    throw new Error(`too many arguments for a length of one byte: ${signature}`)
  return new WebAssembly.Module(
    new Uint8Array(
      [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
        section(
          1,
          [4, 0x60, params.length].concat(
            params,
            [1, I32, 0x60, 1, I32, 1, I32, 0x60, inner.length],
            inner,
            [1, I32, 0x60, 0, 1, I32],
          ),
        ),
        section(2, [
          4,
          1,
          0x67,
          1,
          0x70,
          0,
          2,
          1,
          0x67,
          1,
          0x73,
          0,
          1,
          1,
          0x67,
          1,
          0x6f,
          0,
          3,
          1,
          0x67,
          1,
          0x62,
          3,
          I32,
          1,
        ]),
        section(3, [1, 0]),
        section(7, [1, 1, 0x66, 0, 3]),
        section(10, [1, code.length].concat(code)),
      ),
    ),
  )
}
const meters = new Map<string, WebAssembly.Module>()

export function meter(
  signature: string,
  plain: WebAssembly.ImportValue,
  isOver: () => number,
  rest: WebAssembly.ImportValue,
  budget: WebAssembly.Global,
): WebAssembly.ImportValue {
  let module = meters.get(signature)
  if (!module) meters.set(signature, (module = meterModule(signature)))
  return new WebAssembly.Instance(module, { g: { p: plain, o: isOver, s: rest, b: budget } })
    .exports.f as WebAssembly.ImportValue
}

const narrowers = new Map<string, WebAssembly.Module>()
function narrowModule(signature: string): WebAssembly.Module {
  const params = typesOf(signature)
  const inner = innerOf(signature)
  const code = [0].concat(argumentsOf(signature), [CALL, PLAIN, 0x0b])
  return new WebAssembly.Module(
    new Uint8Array(
      [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
        section(
          1,
          [2, 0x60, params.length].concat(params, [1, I32, 0x60, inner.length], inner, [1, I32]),
        ),
        section(2, [1, 1, 0x67, 1, 0x70, 0, 1]),
        section(3, [1, 0]),
        section(7, [1, 1, 0x66, 0, 1]),
        section(10, [1, code.length].concat(code)),
      ),
    ),
  )
}
/** The import as it is, or behind a Wasm function when `signature` has 64-bit values that JavaScript need not see as BigInts. */
export function narrow(signature: string, plain: WebAssembly.ImportValue): WebAssembly.ImportValue {
  return isNarrowed(signature) ? wrapped(signature, plain) : plain
}
/** Always behind a Wasm function, because only one of those can be in a table. */
export function wrapped(
  signature: string,
  plain: WebAssembly.ImportValue,
): WebAssembly.ImportValue {
  let module = narrowers.get(signature)
  if (!module) narrowers.set(signature, (module = narrowModule(signature)))
  return new WebAssembly.Instance(module, { g: { p: plain } }).exports.f as WebAssembly.ImportValue
}

const wides = new Map<string, WebAssembly.Module>()
function wideModule(signature: string, arity: number): WebAssembly.Module {
  const params = typesOf(signature)
  const inner = Array.from({ length: arity }, () => I32)
  const code = [0].concat(
    argumentsOf(signature),
    [CALL, 0],
    inner.flatMap((_, i) => [LOCAL_GET, i]),
    [CALL, 1, 0x0b],
  )
  return new WebAssembly.Module(
    new Uint8Array(
      [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
        section(
          1,
          [3, 0x60, params.length].concat(
            params,
            [1, I32, 0x60, params.length],
            params,
            [0, 0x60, arity],
            inner,
            [1, I32],
          ),
        ),
        section(2, [2, 1, 0x67, 1, 0x6b, 0, 1, 1, 0x67, 1, 0x70, 0, 2]),
        section(3, [1, 0]),
        section(7, [1, 1, 0x66, 0, 2]),
        section(10, [1, code.length].concat(code)),
      ),
    ),
  )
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
): WebAssembly.ImportValue {
  const key = `${signature}${arity}`
  let module = wides.get(key)
  if (!module) wides.set(key, (module = wideModule(signature, arity)))
  return new WebAssembly.Instance(module, { g: { k: keep as WebAssembly.ImportValue, p: call } })
    .exports.f as WebAssembly.ImportValue
}

const followers = new Map<string, WebAssembly.Module>()
function followModule(signature: string): WebAssembly.Module {
  const params = typesOf(signature)
  const result = params.length
  const code = [1, 1, I32].concat(
    params.flatMap((_, i) => [LOCAL_GET, i]),
    [CALL, PLAIN, LOCAL_TEE, result, 0x41],
    signed(SLOW),
    [0x47, 0x04, 0x40, LOCAL_GET, result, 0x0f, 0x0b, CALL, SUSPENDING, 0x0b],
  )
  return new WebAssembly.Module(
    new Uint8Array(
      [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
        section(1, [2, 0x60, params.length].concat(params, [1, I32, 0x60, 0, 1, I32])),
        section(2, [2, 1, 0x67, 1, 0x70, 0, 0, 1, 0x67, 1, 0x73, 0, 1]),
        section(3, [1, 0]),
        section(7, [1, 1, 0x66, 0, 2]),
        section(10, [1, code.length].concat(code)),
      ),
    ),
  )
}
/** In front of an import in two parts: `first` gets all the arguments, and when it answers `SLOW` the result is that of `second`, which has none and may wait. */
export function follow(
  signature: string,
  first: WebAssembly.ImportValue,
  second: WebAssembly.ImportValue,
): WebAssembly.ImportValue {
  let module = followers.get(signature)
  if (!module) followers.set(signature, (module = followModule(signature)))
  return new WebAssembly.Instance(module, { g: { p: first, s: second } }).exports
    .f as WebAssembly.ImportValue
}

const EXTERNREF = 0x6f
const returners = new Map<string, WebAssembly.Module>()
function returnerModule(signature: string): WebAssembly.Module {
  const params = typesOf(signature)
  const result = params.length
  const [first, wait, back] = [0, 1, 2]
  const code = [1, 1, I32].concat(
    params.flatMap((_, i) => [LOCAL_GET, i]),
    [CALL, first, LOCAL_TEE, result, 0x41],
    signed(SLOW),
    [0x47, 0x04, 0x40, LOCAL_GET, result, RETURN, 0x0b, CALL, wait, CALL, back, 0x0b],
  )
  return new WebAssembly.Module(
    new Uint8Array(
      [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
        section(
          1,
          [3, 0x60, params.length].concat(params, [
            1,
            I32,
            0x60,
            0,
            1,
            EXTERNREF,
            0x60,
            1,
            EXTERNREF,
            1,
            I32,
          ]),
        ),
        section(2, [
          3,
          1,
          0x67,
          1,
          0x66,
          0,
          first,
          1,
          0x67,
          1,
          0x77,
          0,
          wait,
          1,
          0x67,
          1,
          0x62,
          0,
          back,
        ]),
        section(3, [1, 0]),
        section(7, [1, 1, 0x66, 0, 3]),
        section(10, [1, code.length].concat(code)),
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

/** A module that only passes functions on, so that they can be put into a table: with no, one and three i32 arguments. */
const PASS = new Uint8Array(
  [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
    section(1, [3, 0x60, 0, 1, I32, 0x60, 1, I32, 1, I32, 0x60, 3, I32, I32, I32, 1, I32]),
    section(2, [3, 1, 0x67, 1, 0x61, 0, 0, 1, 0x67, 1, 0x62, 0, 1, 1, 0x67, 1, 0x63, 0, 2]),
    section(7, [3, 1, 0x61, 0, 0, 1, 0x62, 0, 1, 1, 0x63, 0, 2]),
  ),
)
let pass: WebAssembly.Module | undefined
export function forTable(
  none: () => number,
  one: (a: number) => number,
  three: (a: number, b: number, c: number) => number,
): readonly WebAssembly.ExportValue[] {
  const { a, b, c } = new WebAssembly.Instance((pass ??= new WebAssembly.Module(PASS)), {
    g: { a: none, b: one, c: three },
  }).exports
  return [a!, b!, c!]
}
