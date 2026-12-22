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
const TO_F64 = 0xb9
/** An argument of a program's import: its type there, its type in JavaScript, and how to get from one to the other. */
interface Argument {
  readonly type: number
  readonly inner: readonly number[]
  readonly change: readonly number[]
}
/**
 * One letter for each argument of a program's import. JavaScript gets an `I` as a BigInt, of an `n` only the low half, as
 * a number, an `f` as the nearest number, and an `x` not at all.
 */
const ARGUMENTS: Readonly<Record<string, Argument>> = {
  i: { type: I32, inner: [I32], change: [] },
  I: { type: I64, inner: [I64], change: [] },
  n: { type: I64, inner: [I32], change: [WRAP] },
  f: { type: I64, inner: [F64], change: [TO_F64] },
  x: { type: I64, inner: [], change: [] },
}
const isNarrowed = (signature: string): boolean => /[nfx]/.test(signature)
const typesOf = (signature: string): number[] => Array.from(signature, (letter) => ARGUMENTS[letter]!.type)
const innerOf = (signature: string): number[] => Array.from(signature).flatMap((letter) => ARGUMENTS[letter]!.inner)
/** Push the arguments as the import behind wants them. */
const argumentsOf = (signature: string): number[] =>
  Array.from(signature).flatMap((letter, i) => (ARGUMENTS[letter]!.inner.length === 0 ? [] : [LOCAL_GET, i].concat(ARGUMENTS[letter]!.change)))

function gateModule(signature: string): WebAssembly.Module {
  const arity = signature.length
  const params = typesOf(signature)
  const inner = innerOf(signature)
  const args = argumentsOf(signature)
  const code = [1, 1, I32].concat(
    args, [CALL, PLAIN, LOCAL_TEE, arity, 0x41], signed(SLOW), [0x47, 0x04, 0x40, LOCAL_GET, arity, 0x0f, 0x0b], args, [CALL, SUSPENDING, 0x0b],
  )
  return new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
    section(1, [2, 0x60, arity].concat(params, [1, I32, 0x60, inner.length], inner, [1, I32])),
    section(2, [2, 1, 0x67, 1, 0x70, 0, 1, 1, 0x67, 1, 0x73, 0, 1]),
    section(3, [1, 0]),
    section(7, [1, 1, 0x66, 0, 2]),
    section(10, [1, code.length].concat(code)),
  )))
}
const modules = new Map<string, WebAssembly.Module>()

export function gate(signature: string, plain: WebAssembly.ImportValue, suspending: WebAssembly.ImportValue): WebAssembly.ImportValue {
  let module = modules.get(signature)
  if (!module) modules.set(signature, (module = gateModule(signature)))
  return new WebAssembly.Instance(module, { g: { p: plain, s: suspending } }).exports.f as WebAssembly.ImportValue
}

const GIVE_WAY = 1

/**
 * A Wasm function around an import that never waits. It counts calls down in a shared global, and when
 * they are used up it calls `giveWay`, which may suspend. Without that, a loop of cheap calls runs until
 * the next loop check, 4096 turns later.
 */
function meterModule(signature: string): WebAssembly.Module {
  const params = typesOf(signature)
  const inner = innerOf(signature)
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
  const inner = innerOf(signature)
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

// ---- All of them in one instance ----

function keptModule(kept: Map<string, WebAssembly.Module>, key: string, make: () => WebAssembly.Module): WebAssembly.Module {
  const module = kept.get(key) ?? make()
  kept.set(key, module)
  return module
}
/** A note that an import is made from others, which may be notes themselves. `Fronts.fill` makes it once they are functions. */
export class Made {
  constructor(readonly parts: readonly WebAssembly.ImportValue[], readonly make: (...parts: WebAssembly.ImportValue[]) => WebAssembly.ImportValue) {}
}
/** Makes it now if it can, or else leaves a note. */
export function madeFrom(parts: readonly WebAssembly.ImportValue[], make: (...parts: WebAssembly.ImportValue[]) => WebAssembly.ImportValue): WebAssembly.ImportValue {
  const hasNotes = parts.some((part: unknown) => part instanceof Front || part instanceof Made)
  return hasNotes ? (new Made(parts, make) as unknown as WebAssembly.ImportValue) : make(...parts)
}
/** What stands between a program and one of its imports. */
export enum Between {
  Gate = "gate",
  Meter = "meter",
}
/** A note that an import wants a function in front of it. `Fronts.fill` puts the function in its place. */
export class Front {
  readonly shape: string
  constructor(readonly between: Between, readonly signature: string, readonly plain: WebAssembly.ImportValue, readonly suspending?: WebAssembly.ImportValue) {
    this.shape = `${between} ${signature}`
  }
}
function frontsIn(value: unknown): readonly Front[] {
  if (value instanceof Front) return [value]
  return value instanceof Made ? value.parts.flatMap(frontsIn) : []
}
const HIGH_BIT = 0x80
const u32 = (value: number): number[] => (value < HIGH_BIT ? [value] : [(value & (HIGH_BIT - 1)) | HIGH_BIT].concat(u32(value >>> 7)))
const list = (items: readonly (readonly number[])[]): number[] => u32(items.length).concat(items.flat())
const named = (name: string): number[] => [name.length].concat(Array.from(new TextEncoder().encode(name)))
const long = (id: number, items: readonly (readonly number[])[]): number[] => {
  const body = list(items)
  return [id].concat(u32(body.length), body)
}
const FUNCTION = 0
const GLOBAL = 3
/** Of the giving way, which every meter calls. */
const NO_VALUES = [0x60, 0, 0]

/** A module with one function for each shape. It imports `p.N` and, for a gate, `s.N`, and exports `N`. */
function frontsModule(shapes: readonly string[]): WebAssembly.Module {
  const types = [NO_VALUES.join()]
  const typeOf = (params: readonly number[]): number => {
    const type = [0x60, params.length].concat(params, [1, I32]).join()
    if (!types.includes(type)) types.push(type)
    return types.indexOf(type)
  }
  const imports = [named("g").concat(named("s"), [FUNCTION, 0]), named("g").concat(named("b"), [GLOBAL, I32, 1])]
  const functions: number[] = []
  const bodies: number[][] = []
  let imported = 1
  for (const [i, shape] of shapes.entries()) {
    const [between, signature = ""] = shape.split(" ") as [Between, string?]
    const inner = typeOf(innerOf(signature))
    const plain = u32(imported++)
    imports.push(named("p").concat(named(String(i)), [FUNCTION], u32(inner)))
    const args = argumentsOf(signature)
    const result = signature.length
    functions.push(typeOf(typesOf(signature)))
    if (between === Between.Meter) {
      bodies.push(args.concat([CALL], plain, [0x21, result, 0x23, 0, 0x41, 1, 0x6b, 0x24, 0, 0x23, 0, 0x41, 0, 0x4c, 0x04, 0x40, CALL, 0, 0x0b, LOCAL_GET, result, 0x0b]))
      continue
    }
    const suspending = u32(imported++)
    imports.push(named("s").concat(named(String(i)), [FUNCTION], u32(inner)))
    bodies.push(args.concat([CALL], plain, [LOCAL_TEE, result, 0x41], signed(SLOW), [0x47, 0x04, 0x40, LOCAL_GET, result, 0x0f, 0x0b], args, [CALL], suspending, [0x0b]))
  }
  const codes = bodies.map((body) => {
    const code = [1, 1, I32].concat(body)
    return u32(code.length).concat(code)
  })
  return new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
    long(1, types.map((type) => type.split(",").map(Number))),
    long(2, imports),
    long(3, functions.map(u32)),
    long(7, shapes.map((_, i) => named(String(i)).concat([FUNCTION], u32(imported + i)))),
    long(10, codes),
  )))
}
/** How many functions of a shape the programs of the release need at most. For one that needs more, the module is made again. */
const MOST: Readonly<Record<string, number>> = {
  "gate ": 3, "gate i": 2, "gate iIfi": 1, "gate ii": 6, "gate iifi": 1, "gate iii": 1, "gate iiifi": 2, "gate iiii": 5, "gate iiiii": 1,
  "meter ": 6, "meter i": 7, "meter iI": 1, "meter iIIi": 2, "meter iIi": 1, "meter iIii": 1, "meter ii": 18, "meter iii": 9, "meter iiiI": 1, "meter iiiIi": 1, "meter iiii": 2, "meter iiiiIIi": 1, "meter iiiii": 4, "meter iiiiii": 4, "meter iiiiiii": 1, "meter iiiiinxii": 1, "meter iiiiinxiii": 1,
}

/**
 * The functions in front of a program's imports. An engine takes 10 to 70 µs for an instance, so a program's come from
 * one, and the module is the same for all programs: it has room for each shape, and what a program does not need stays
 * empty. So its functions are compiled once.
 */
export class Fronts {
  private room = new Map(Object.entries(MOST))
  private shapes: string[] = []
  private module: WebAssembly.Module | undefined

  constructor(private readonly budget: WebAssembly.Global, private readonly nothing: { readonly plain: WebAssembly.ImportValue; readonly suspending: WebAssembly.ImportValue }) {}

  /** Replace the notes among `imports` by functions, and those that others are made from. */
  fill(imports: WebAssembly.Imports, giveWay: WebAssembly.ImportValue): void {
    const spaces = Object.values(imports)
    const fronts = spaces.flatMap((space) => Object.values(space).flatMap(frontsIn))
    if (fronts.length === 0) return
    const module = this.moduleFor(fronts)
    const left = Map.groupBy(fronts, ({ shape }) => shape)
    const placed = this.shapes.map((shape) => left.get(shape)?.pop())
    const { plain, suspending } = this.nothing
    const { exports } = new WebAssembly.Instance(module, {
      g: { s: giveWay, b: this.budget },
      p: Object.fromEntries(placed.map((front, i) => [i, front?.plain ?? plain])),
      s: Object.fromEntries(placed.map((front, i) => [i, front?.suspending ?? suspending])),
    })
    const at = new Map(placed.map((front, i) => [front, i]))
    const made = (value: unknown): WebAssembly.ImportValue => {
      if (value instanceof Front) return exports[String(at.get(value))] as WebAssembly.ImportValue
      if (value instanceof Made) return value.make(...value.parts.map(made))
      return value as WebAssembly.ImportValue
    }
    for (const space of spaces) for (const [name, value] of Object.entries(space)) space[name] = made(value)
  }
  private moduleFor(fronts: readonly Front[]): WebAssembly.Module {
    const needs = new Map<string, number>()
    for (const { shape } of fronts) needs.set(shape, (needs.get(shape) ?? 0) + 1)
    const fits = Array.from(needs).every(([shape, count]) => count <= (this.room.get(shape) ?? 0))
    if (this.module && fits) return this.module
    for (const [shape, count] of needs) this.room.set(shape, Math.max(count, this.room.get(shape) ?? 0))
    this.shapes = Array.from(this.room).flatMap(([shape, count]) => Array<string>(count).fill(shape))
    return (this.module = frontsModule(this.shapes))
  }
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
  const module = keptModule(wides, `${signature}${arity}`, () => wideModule(signature, arity))
  return madeFrom([call], (p) => new WebAssembly.Instance(module, { g: { k: keep as WebAssembly.ImportValue, p } }).exports.f as WebAssembly.ImportValue)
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
  const module = keptModule(followers, signature, () => followModule(signature))
  return madeFrom([first, second], (p, s) => new WebAssembly.Instance(module, { g: { p, s } }).exports.f as WebAssembly.ImportValue)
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
  const through = (type: number, args: readonly number[] = []): number[] => [7 + args.length, 0].concat(args, [0x41, 0, CALL_INDIRECT, type, 0, 0x0b])
  const module = new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
    section(1, [4, 0x60, 0, 0, 0x60, 0, 1, I32, 0x60, 2, I32, I32, 0, 0x60, 3, I32, I32, I32, 0]),
    section(3, [4, 0, 1, 2, 3]),
    section(4, [1, FUNCREF, 0, 1]),
    section(7, [5, 1, 0x74, 1, 0, 1, 0x73, 0, 0, 1, 0x64, 0, 1, 1, 0x68, 0, 2, 1, 0x61, 0, 3]),
    section(10, [4].concat(through(0), through(1), through(2, [LOCAL_GET, 0, LOCAL_GET, 1]), through(3, [LOCAL_GET, 0, LOCAL_GET, 1, LOCAL_GET, 2]))),
  )))
  const { t, s, d, h, a } = new WebAssembly.Instance(module).exports as unknown as { t: WebAssembly.Table; s: EntranceExports["start"]; d: EntranceExports["dispatch"]; h: EntranceExports["thread"]; a: EntranceExports["again"] }
  return { slot: t, start: s, dispatch: d, thread: h, again: a }
}

/** A module that only passes functions on, so that they can be put into a table: with no, one and three i32 arguments. */
const PASS = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
  section(1, [3, 0x60, 0, 1, I32, 0x60, 1, I32, 1, I32, 0x60, 3, I32, I32, I32, 1, I32]),
  section(2, [3, 1, 0x67, 1, 0x61, 0, 0, 1, 0x67, 1, 0x62, 0, 1, 1, 0x67, 1, 0x63, 0, 2]),
  section(7, [3, 1, 0x61, 0, 0, 1, 0x62, 0, 1, 1, 0x63, 0, 2]),
))
let pass: WebAssembly.Module | undefined
export function forTable(none: () => number, one: (a: number) => number, three: (a: number, b: number, c: number) => number): readonly WebAssembly.ExportValue[] {
  const { a, b, c } = new WebAssembly.Instance((pass ??= new WebAssembly.Module(PASS)), { g: { a: none, b: one, c: three } }).exports
  return [a!, b!, c!]
}
