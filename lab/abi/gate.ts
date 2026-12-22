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

const I64 = 0x7e
const F64 = 0x7c
const WRAP = 0xa7
const CONVERT = 0xb9
/**
 * The types of a program's import, one letter each. JavaScript gets an `I` as a BigInt, a `d` as a number, of an `n` only
 * the low half, as a number, and an `x` not at all. An `f` is what became of a `d`.
 */
const VALUE: Readonly<Record<string, number>> = { i: I32, I: I64, n: I64, x: I64, d: I64, f: F64 }
const CONVERSION: Readonly<Record<string, readonly number[]>> = { n: [WRAP], d: [CONVERT] }
const passed = (signature: string): string => signature.replaceAll("x", "").replaceAll("n", "i").replaceAll("d", "f")
const isNarrowed = (signature: string): boolean => /[nxd]/.test(signature)
const typesOf = (signature: string): number[] => Array.from(signature, (type) => VALUE[type]!)
/** Push the arguments as the import behind wants them. */
const argumentsOf = (signature: string): number[] => Array.from(signature).flatMap((type, i) => (type === "x" ? [] : [LOCAL_GET, i].concat(CONVERSION[type] ?? [])))

function gateModule(signature: string): WebAssembly.Module {
  const params = typesOf(signature)
  const inner = typesOf(passed(signature))
  const result = params.length
  const args = argumentsOf(signature)
  const code = [1, 1, I32].concat(
    args, [CALL, PLAIN, LOCAL_TEE, result, 0x41], signed(SLOW), [0x47, 0x04, 0x40, LOCAL_GET, result, 0x0f, 0x0b], args, [CALL, SUSPENDING, 0x0b],
  )
  return new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
    section(1, [2, 0x60, params.length].concat(params, [1, I32, 0x60, inner.length], inner, [1, I32])),
    section(2, [2, 1, 0x67, 1, 0x70, 0, 1, 1, 0x67, 1, 0x73, 0, 1]),
    section(3, [1, 0]),
    section(7, [1, 1, 0x66, 0, 2]),
    section(10, [1, code.length].concat(code)),
  )))
}
const gates = new Map<string, WebAssembly.Module>()

export function gate(signature: string, plain: WebAssembly.ImportValue, suspending: WebAssembly.ImportValue): WebAssembly.ImportValue {
  let module = gates.get(signature)
  if (!module) gates.set(signature, (module = gateModule(signature)))
  return new WebAssembly.Instance(module, { g: { p: plain, s: suspending } }).exports.f as WebAssembly.ImportValue
}

const GIVE_WAY = 1
const IS_OVER = 2

/**
 * A Wasm function around an import that never waits. It counts calls down in a shared global. When they are used up it
 * asks `isOver`, and only if that is not 0 it calls `giveWay`, which may suspend. Without that, a loop of cheap calls
 * runs until the next loop check, 4096 turns later. A call that costs as much as many takes more from the global itself.
 */
function meterModule(signature: string): WebAssembly.Module {
  const params = typesOf(signature)
  const inner = typesOf(passed(signature))
  const result = params.length
  const code = [1, 1, I32].concat(
    argumentsOf(signature), [CALL, PLAIN, 0x21, result],
    [0x23, 0, 0x41, 1, 0x6b, 0x24, 0, 0x23, 0, 0x41, 0, 0x4c, 0x04, 0x40, CALL, IS_OVER, 0x04, 0x40, CALL, GIVE_WAY, 0x0b, 0x0b, LOCAL_GET, result, 0x0b],
  )
  return new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
    section(1, [4, 0x60, params.length].concat(params, [1, I32, 0x60, 0, 0, 0x60, inner.length], inner, [1, I32, 0x60, 0, 1, I32])),
    section(2, [4, 1, 0x67, 1, 0x70, 0, 2, 1, 0x67, 1, 0x73, 0, 1, 1, 0x67, 1, 0x6f, 0, 3, 1, 0x67, 1, 0x62, 3, I32, 1]),
    section(3, [1, 0]),
    section(7, [1, 1, 0x66, 0, 3]),
    section(10, [1, code.length].concat(code)),
  )))
}
const meters = new Map<string, WebAssembly.Module>()

export function meter(
  signature: string, plain: WebAssembly.ImportValue, isOver: () => number, giveWay: WebAssembly.ImportValue, budget: WebAssembly.Global,
): WebAssembly.ImportValue {
  let module = meters.get(signature)
  if (!module) meters.set(signature, (module = meterModule(signature)))
  return new WebAssembly.Instance(module, { g: { p: plain, o: isOver, s: giveWay, b: budget } }).exports.f as WebAssembly.ImportValue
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
  return isNarrowed(signature) ? wrapped(signature, plain) : plain
}
/** Always behind a Wasm function, because only one of those can be in a table. */
export function wrapped(signature: string, plain: WebAssembly.ImportValue): WebAssembly.ImportValue {
  let module = narrowers.get(signature)
  if (!module) narrowers.set(signature, (module = narrowModule(signature)))
  return new WebAssembly.Instance(module, { g: { p: plain } }).exports.f as WebAssembly.ImportValue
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
