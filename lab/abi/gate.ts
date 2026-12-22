/**
 * A Wasm function in front of a waiting import. It calls a plain import first, and the suspending one
 * only when that answered `SLOW`. So a call that need not wait costs a plain call, and a loop check
 * may run where the engine allows no suspension, such as an export that the host calls directly.
 */
export const SLOW = -0x10002

const I32 = 0x7f
const LOCAL_GET = 0x20
const LOCAL_TEE = 0x22
const CALL = 0x10
const PLAIN = 0
const SUSPENDING = 1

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

function gateModule(arity: number): WebAssembly.Module {
  const params = Array.from({ length: arity }, () => I32)
  const args = params.flatMap((_, i) => [LOCAL_GET, i])
  const code = [1, 1, I32].concat(
    args, [CALL, PLAIN, LOCAL_TEE, arity, 0x41], signed(SLOW), [0x47, 0x04, 0x40, LOCAL_GET, arity, 0x0f, 0x0b], args, [CALL, SUSPENDING, 0x0b],
  )
  return new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
    section(1, [1, 0x60, arity].concat(params, [1, I32])),
    section(2, [2, 1, 0x67, 1, 0x70, 0, 0, 1, 0x67, 1, 0x73, 0, 0]),
    section(3, [1, 0]),
    section(7, [1, 1, 0x66, 0, 2]),
    section(10, [1, code.length].concat(code)),
  )))
}
const modules: (WebAssembly.Module | undefined)[] = []

export function gate(arity: number, plain: WebAssembly.ImportValue, suspending: WebAssembly.ImportValue): WebAssembly.ImportValue {
  const module = (modules[arity] ??= gateModule(arity))
  return new WebAssembly.Instance(module, { g: { p: plain, s: suspending } }).exports.f as WebAssembly.ImportValue
}

const I64 = 0x7e
const WRAP = 0xa7
/** The types of a program's import, one letter each. JavaScript gets an `I` as a BigInt, of an `n` only the low half, as a number, and an `x` not at all. */
const VALUE: Readonly<Record<string, number>> = { i: I32, I: I64, n: I64, x: I64 }
const passed = (signature: string): string => signature.replaceAll("x", "").replaceAll("n", "i")
const isNarrowed = (signature: string): boolean => /[nx]/.test(signature)
const typesOf = (signature: string): number[] => Array.from(signature, (type) => VALUE[type]!)
/** Push the arguments as the import behind wants them. */
const argumentsOf = (signature: string): number[] => Array.from(signature).flatMap((type, i) => (type === "x" ? [] : type === "n" ? [LOCAL_GET, i, WRAP] : [LOCAL_GET, i]))
const GIVE_WAY = 1

/**
 * A Wasm function around an import that never waits. It counts calls down in a shared global, and when
 * they are used up it calls `giveWay`, which may suspend. Without that, a loop of cheap calls runs until
 * the next loop check, 4096 turns later.
 */
function meterModule(signature: string): WebAssembly.Module {
  const params = typesOf(signature)
  const inner = typesOf(passed(signature))
  const result = params.length
  const code = [1, 1, I32].concat(
    argumentsOf(signature), [CALL, PLAIN, 0x21, result],
    [0x23, 0, 0x41, 1, 0x6b, 0x24, 0, 0x23, 0, 0x41, 0, 0x4c, 0x04, 0x40, CALL, GIVE_WAY, 0x0b, LOCAL_GET, result, 0x0b],
  )
  return new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
    section(1, [3, 0x60, params.length].concat(params, [1, I32, 0x60, 0, 0, 0x60, inner.length], inner, [1, I32])),
    section(2, [3, 1, 0x67, 1, 0x70, 0, 2, 1, 0x67, 1, 0x73, 0, 1, 1, 0x67, 1, 0x62, 3, I32, 1]),
    section(3, [1, 0]),
    section(7, [1, 1, 0x66, 0, 2]),
    section(10, [1, code.length].concat(code)),
  )))
}
const meters = new Map<string, WebAssembly.Module>()

export function meter(signature: string, plain: WebAssembly.ImportValue, giveWay: WebAssembly.ImportValue, budget: WebAssembly.Global): WebAssembly.ImportValue {
  let module = meters.get(signature)
  if (!module) meters.set(signature, (module = meterModule(signature)))
  return new WebAssembly.Instance(module, { g: { p: plain, s: giveWay, b: budget } }).exports.f as WebAssembly.ImportValue
}

const narrowers = new Map<string, WebAssembly.Module>()
function narrowModule(signature: string): WebAssembly.Module {
  const params = typesOf(signature)
  const inner = typesOf(passed(signature))
  const code = [0].concat(argumentsOf(signature), [CALL, PLAIN, 0x0b])
  return new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
    section(1, [2, 0x60, params.length].concat(params, [1, I32, 0x60, inner.length], inner, [1, I32])),
    section(2, [1, 1, 0x67, 1, 0x70, 0, 1]),
    section(3, [1, 0]),
    section(7, [1, 1, 0x66, 0, 1]),
    section(10, [1, code.length].concat(code)),
  )))
}
/** The import as it is, or behind a Wasm function when `signature` has 64-bit values that JavaScript need not see as BigInts. */
export function narrow(signature: string, plain: WebAssembly.ImportValue): WebAssembly.ImportValue {
  if (!isNarrowed(signature)) return plain
  let module = narrowers.get(signature)
  if (!module) narrowers.set(signature, (module = narrowModule(signature)))
  return new WebAssembly.Instance(module, { g: { p: plain } }).exports.f as WebAssembly.ImportValue
}

const wides = new Map<string, WebAssembly.Module>()
function wideModule(signature: string, arity: number): WebAssembly.Module {
  const params = typesOf(signature)
  const inner = Array.from({ length: arity }, () => I32)
  const code = [0].concat(argumentsOf(signature), [CALL, 0], inner.flatMap((_, i) => [LOCAL_GET, i]), [CALL, 1, 0x0b])
  return new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
    section(1, [3, 0x60, params.length].concat(params, [1, I32, 0x60, params.length], params, [0, 0x60, arity], inner, [1, I32])),
    section(2, [2, 1, 0x67, 1, 0x6b, 0, 1, 1, 0x67, 1, 0x70, 0, 2]),
    section(3, [1, 0]),
    section(7, [1, 1, 0x66, 0, 2]),
    section(10, [1, code.length].concat(code)),
  )))
}
/**
 * In front of a waiting import that has more arguments than those take, or a 64-bit one: `keep` gets all of them
 * first, and `call` the first `arity`. A Wasm function, because no JavaScript may stand between a program and its wait.
 */
export function wide(signature: string, keep: (...args: never[]) => void, call: WebAssembly.ImportValue, arity: number): WebAssembly.ImportValue {
  const key = `${signature}${arity}`
  let module = wides.get(key)
  if (!module) wides.set(key, (module = wideModule(signature, arity)))
  return new WebAssembly.Instance(module, { g: { k: keep as WebAssembly.ImportValue, p: call } }).exports.f as WebAssembly.ImportValue
}

const followers = new Map<string, WebAssembly.Module>()
function followModule(signature: string): WebAssembly.Module {
  const params = typesOf(signature)
  const result = params.length
  const code = [1, 1, I32].concat(
    params.flatMap((_, i) => [LOCAL_GET, i]), [CALL, PLAIN, LOCAL_TEE, result, 0x41], signed(SLOW), [0x47, 0x04, 0x40, LOCAL_GET, result, 0x0f, 0x0b, CALL, SUSPENDING, 0x0b],
  )
  return new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
    section(1, [2, 0x60, params.length].concat(params, [1, I32, 0x60, 0, 1, I32])),
    section(2, [2, 1, 0x67, 1, 0x70, 0, 0, 1, 0x67, 1, 0x73, 0, 1]),
    section(3, [1, 0]),
    section(7, [1, 1, 0x66, 0, 2]),
    section(10, [1, code.length].concat(code)),
  )))
}
/** In front of an import in two parts: `first` gets all the arguments, and when it answers `SLOW` the result is that of `second`, which has none and may wait. */
export function follow(signature: string, first: WebAssembly.ImportValue, second: WebAssembly.ImportValue): WebAssembly.ImportValue {
  let module = followers.get(signature)
  if (!module) followers.set(signature, (module = followModule(signature)))
  return new WebAssembly.Instance(module, { g: { p: first, s: second } }).exports.f as WebAssembly.ImportValue
}

const FUNCREF = 0x70
const CALL_INDIRECT = 0x11
/** What an entrance calls: a program's `_start`, and its signal dispatcher. */
export interface EntranceExports {
  readonly slot: WebAssembly.Table
  start(): void
  dispatch(): number
}
/**
 * Two Wasm functions that call whatever is in a table's only slot. They are made `promising` once, because
 * Firefox takes about 0.2 ms to do that and would otherwise do it for every program.
 */
export function entrance(): EntranceExports {
  const through = (type: number): number[] => [7, 0, 0x41, 0, CALL_INDIRECT, type, 0, 0x0b]
  const module = new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
    section(1, [2, 0x60, 0, 0, 0x60, 0, 1, I32]),
    section(3, [2, 0, 1]),
    section(4, [1, FUNCREF, 0, 1]),
    section(7, [3, 1, 0x74, 1, 0, 1, 0x73, 0, 0, 1, 0x64, 0, 1]),
    section(10, [2].concat(through(0), through(1))),
  )))
  const { t, s, d } = new WebAssembly.Instance(module).exports as unknown as { t: WebAssembly.Table; s(): void; d(): number }
  return { slot: t, start: s, dispatch: d }
}
