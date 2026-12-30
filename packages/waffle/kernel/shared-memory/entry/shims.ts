/**
 * Wasm functions between a program and what it calls. An exchange may have to wait before a call and after it, and no
 * JavaScript may stand between a program and its wait. All that they call is guarded already, see `gate.ts`.
 */
import {
  type Bytes,
  CALL,
  END,
  I32,
  listed,
  LOCAL_GET,
  LOCAL_TEE,
  RETURN,
  section,
  signed,
  SLOW,
  typeOf,
  typesOf,
  unsigned,
} from "../../abi/gate.ts"

const I64 = 0x7e
const VOID = 0x40
const IF = 0x04
const ELSE = 0x05
const UNREACHABLE = 0x00
const DROP = 0x1a
const LOCAL_SET = 0x21
const I32_CONST = 0x41
const I32_EQ = 0x46
const I32_WRAP = 0xa7
const EXTEND_U = 0xad
const FUNCTION = 0
const MEMORY = 2
const GLOBAL = 3
const GLOBAL_GET = 0x23
const EQZ = 0x45
/** `i32.atomic.load` at the address itself. */
const ATOMIC_LOAD = [0xfe, 0x10, 2, 0] as const
/** Any shared memory goes in here. That reserves nothing, because the memory is there already. */
const ANY_SHARED = [3, 0].concat(unsigned(65536))
const VARIABLE = 1
/** The engine's own instruction traps where these imports answer so. */
const TRAPS = -1

/** Room for every i32 that an import of today has. */
export const MOST_ARGUMENTS = 11

export interface Bounded {
  /** What `before` and `after` get to know the call by. */
  readonly index: number
  /** One letter for each argument, `i` or `I`. */
  readonly signature: string
  readonly hasResult: boolean
  readonly hasAfter: boolean
  readonly call: WebAssembly.ImportValue
}
export interface Ports {
  /** Gets the index and `MOST_ARGUMENTS` numbers, those of 64 bits left out. 0, or `SLOW` before `wait`, or the result instead of the call. */
  readonly before: WebAssembly.ImportValue
  /** Gets the index. 0, or `SLOW` before `wait`. */
  readonly after: WebAssembly.ImportValue
  /** Has no arguments, answers 0 and may suspend the program. */
  readonly wait: WebAssembly.ImportValue
}

const constant = (value: number): number[] => [I32_CONST].concat(signed(value))
const nameOf = (text: string): number[] =>
  unsigned(text.length).concat(Array.from(text, (letter) => letter.charCodeAt(0)))
const importOf = (name: string, kind: number, type: Bytes): number[] =>
  nameOf("g").concat(nameOf(name), kind, type)
const imported = (name: string, type: number): number[] => importOf(name, FUNCTION, unsigned(type))
const call = (at: number): number[] => [CALL].concat(unsigned(at))
const get = (at: number): number[] => [LOCAL_GET].concat(unsigned(at))
const functionOf = (locals: Bytes, code: Bytes): number[] => {
  const body = listed(locals.map((type) => [1, type])).concat(code, END)
  return unsigned(body.length).concat(body)
}
const instantiate = (bytes: Bytes, calls: WebAssembly.ModuleImports): WebAssembly.Exports =>
  new WebAssembly.Instance(moduleOf(bytes), { g: calls }).exports

const modules = new Map<string, WebAssembly.Module>()
/** Programs that import the same get the same module. */
function moduleOf(bytes: Bytes): WebAssembly.Module {
  const code = Uint8Array.from(bytes)
  const key = String.fromCharCode(...code)
  let module = modules.get(key)
  if (!module) modules.set(key, (module = new WebAssembly.Module(code)))
  return module
}
interface Parts {
  readonly types: readonly Bytes[]
  readonly imports: readonly Bytes[]
  /** What it imports that is no function. */
  readonly others?: readonly Bytes[]
  /** The type of each function. */
  readonly functions: readonly number[]
  readonly bodies: readonly Bytes[]
}
/** Exports its functions by their numbers. */
function bytesOf({ types, imports, others = [], functions, bodies }: Parts): number[] {
  const exported = functions.map((_, i) =>
    nameOf(String(i)).concat(FUNCTION, unsigned(imports.length + i)),
  )
  return [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
    section(1, listed(types)),
    section(2, listed(imports.concat(others))),
    section(3, listed(functions.map(unsigned))),
    section(7, listed(exported)),
    section(10, unsigned(bodies.length).concat(bodies.flat())),
  )
}

enum Port {
  Before,
  After,
  Wait,
  COUNT,
}
/** Leaves what the last call has answered, unless that was `SLOW`: then the program waits, and it leaves the answer of that. */
const unlessSlow = (wait: number, result: number): number[] =>
  [LOCAL_TEE].concat(
    unsigned(result),
    constant(SLOW),
    [I32_EQ, IF, I32],
    call(wait),
    [ELSE],
    get(result),
    [END],
  )

function boundedBody({ index, signature, hasResult, hasAfter }: Bounded, target: number): number[] {
  const letters = Array.from(signature)
  const result = letters.length
  const all = letters.flatMap((_, i) => get(i))
  const small = letters.flatMap((letter, i) => (letter === "i" ? [get(i)] : []))
  const missing = Array.from({ length: MOST_ARGUMENTS - small.length }, () => constant(0))
  const before = constant(index).concat(small.flat(), missing.flat(), call(Port.Before))
  const after = constant(index).concat(call(Port.After), unlessSlow(Port.Wait, result + 1), DROP)
  const code = before.concat(
    unlessSlow(Port.Wait, result),
    [LOCAL_TEE],
    unsigned(result),
    [IF, VOID],
    hasResult ? get(result) : [],
    [RETURN, END],
    all,
    call(target),
    hasResult ? [LOCAL_SET].concat(unsigned(result)) : [],
    hasAfter ? after : [],
    hasResult ? get(result) : [],
  )
  return functionOf([I32, I32], code)
}
/** The same calls, each with an exchange before it and after it. */
export function bounded(calls: readonly Bounded[], ports: Ports): WebAssembly.ImportValue[] {
  const small = Array.from({ length: MOST_ARGUMENTS + 1 }, () => I32)
  const types = [typeOf(small, I32), typeOf([I32], I32), typeOf([], I32)].concat(
    calls.map(typeOfCall),
  )
  const imports = [imported("b", Port.Before), imported("a", Port.After), imported("w", Port.Wait)]
  const bytes = bytesOf({
    types,
    imports: imports.concat(calls.map((_, i) => imported(`c${i}`, Port.COUNT + i))),
    functions: calls.map((_, i) => Port.COUNT + i),
    bodies: calls.map((each, i) => boundedBody(each, Port.COUNT + i)),
  })
  const targets = Object.fromEntries(calls.map((each, i) => [`c${i}`, each.call]))
  const { before: b, after: a, wait: w } = ports
  const exports = instantiate(bytes, { b, a, w, ...targets })
  return calls.map((_, i) => exports[i] as WebAssembly.ImportValue)
}

const typeOfCall = ({ signature, hasResult }: Bounded): number[] =>
  hasResult ? typeOf(typesOf(signature), I32) : typeOf(typesOf(signature))

/** Where the kernel says whether a program has mapped anything. */
export interface MapsWord {
  readonly tables: WebAssembly.Memory
  /** Its byte in there, for the program that runs now. */
  readonly mapsAt: WebAssembly.Global
}
/**
 * The same calls again for a program that has mapped nothing, which so pays for one look and no JavaScript. `made` is what
 * `bounded` has made of them. The kernel's word and nothing in this Worker, because a thread in another one can map the first file.
 */
export function whenMapped(
  calls: readonly Bounded[],
  made: readonly WebAssembly.ImportValue[],
  { tables, mapsAt }: MapsWord,
): WebAssembly.ImportValue[] {
  const body = ({ signature }: Bounded, i: number): number[] => {
    const all = Array.from(signature).flatMap((_, at) => get(at))
    const isUnmapped = [GLOBAL_GET, 0].concat(ATOMIC_LOAD, EQZ)
    return functionOf(
      [],
      isUnmapped.concat([IF, VOID], all, call(i), [RETURN, END], all, call(calls.length + i)),
    )
  }
  const bytes = bytesOf({
    types: calls.map(typeOfCall),
    imports: calls
      .map((_, i) => imported(`c${i}`, i))
      .concat(calls.map((_, i) => imported(`b${i}`, i))),
    others: [importOf("m", MEMORY, ANY_SHARED), importOf("a", GLOBAL, [I32, VARIABLE])],
    functions: calls.map((_, i) => i),
    bodies: calls.map(body),
  })
  const targets = Object.fromEntries(
    calls.flatMap((each, i) => [
      [`c${i}`, each.call],
      [`b${i}`, made[i]!],
    ]),
  )
  const exports = instantiate(bytes, { m: tables, a: mapsAt, ...targets })
  return calls.map((_, i) => exports[i] as WebAssembly.ImportValue)
}

/** What `__waffle_atomic` leads to. */
export interface AtomicPorts {
  /** `(address, expected, timeout, offset)`. */
  readonly wait32: WebAssembly.ImportValue
  readonly wait64: WebAssembly.ImportValue
  /** `(address, count, offset)`. */
  readonly wake: WebAssembly.ImportValue
  /** Gets all that the instruction has. 0, or `SLOW` before `wait`. */
  readonly begin: WebAssembly.ImportValue
  readonly wait: WebAssembly.ImportValue
  /** What the instruction read. */
  readonly value: () => bigint
}
/** The subopcodes of the instructions that sleep and wake. */
enum Futex {
  Notify,
  Wait32,
  Wait64,
}
enum AtomicPort {
  Wait32,
  Wait64,
  Wake,
  Begin,
  Wait,
  Value,
  COUNT,
}
/** The import that a program calls instead of an atomic instruction on what may be mapped. */
export function atomicShim(ports: AtomicPorts): WebAssembly.ImportValue {
  const [opcode, address, first, second, result] = [0, 1, 2, 3, 4]
  const isOp = (op: Futex): number[] => get(opcode).concat(constant(op), [I32_EQ, IF, VOID])
  const answer = get(result).concat([EXTEND_U, RETURN, END])
  const slept = [LOCAL_TEE, result].concat(
    constant(TRAPS),
    [I32_EQ, IF, VOID, UNREACHABLE, END],
    answer,
  )
  const code = isOp(Futex.Wait32).concat(
    get(address),
    get(first),
    [I32_WRAP],
    get(second),
    constant(0),
    call(AtomicPort.Wait32),
    slept,
    isOp(Futex.Wait64),
    get(address),
    get(first),
    get(second),
    constant(0),
    call(AtomicPort.Wait64),
    slept,
    isOp(Futex.Notify),
    get(address),
    get(first),
    [I32_WRAP],
    constant(0),
    call(AtomicPort.Wake),
    [LOCAL_SET, result],
    answer,
    get(opcode),
    get(address),
    get(first),
    get(second),
    call(AtomicPort.Begin),
    unlessSlow(AtomicPort.Wait, result),
    [DROP],
    call(AtomicPort.Value),
  )
  const types = [
    typeOf([I32, I32, I64, I32], I32),
    typeOf([I32, I64, I64, I32], I32),
    typeOf([I32, I32, I32], I32),
    typeOf([I32, I32, I64, I64], I32),
    typeOf([], I32),
    typeOf([], I64),
    typeOf([I32, I32, I64, I64], I64),
  ]
  const names = ["t", "u", "k", "b", "w", "v"]
  const bytes = bytesOf({
    types,
    imports: names.map(imported),
    functions: [AtomicPort.COUNT],
    bodies: [functionOf([I32], code)],
  })
  const { wait32: t, wait64: u, wake: k, begin: b, wait: w, value } = ports
  const v = value as WebAssembly.ImportValue
  return instantiate(bytes, { t, u, k, b, w, v })[0] as WebAssembly.ImportValue
}
