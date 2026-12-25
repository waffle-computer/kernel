/**
 * Looks at a module of the kernel after the linker, and takes out what only the linker and people need. Every Worker has an
 * instance of the module on the same memory. So nothing in it may be state: no data, no variables and no stack, or the
 * instances would write over each other's. The compiler decides whether there is any and not the source, so each build is
 * looked at. What this does not know, it refuses.
 */
import { CUT_OFF, guarded, LIMITS_BYTES, THROWN } from "../kernel/core/module-shape.ts"
import {
  WASM_FUNC_TYPE,
  WasmAtomic,
  WasmImportKind,
  WasmMisc,
  WasmMutability,
  WasmOp,
  WasmSection,
  WasmSimd,
  WasmValType,
} from "../memory/wasm-format.ts"

/** What a module may have. */
export interface Allowed {
  /** `module.name`, or `module.*` for all of one. */
  readonly imports: readonly string[]
  /** Variables of its own. Each is one register that nobody else sees. */
  readonly variables: readonly string[]
}
/** Puts these bytes at the end of a module, as a section that engines go over. */
export function withSection(module: Uint8Array, name: string, bytes: Uint8Array): Uint8Array {
  const text = new TextEncoder().encode(name)
  const title = Buffer.concat([numberOf(text.length), text])
  const size = numberOf(title.length + bytes.length)
  return Buffer.concat([module, Uint8Array.of(WasmSection.Custom), size, title, bytes])
}
/** An unsigned number as a module writes it, seven bits at a time. */
function numberOf(value: number): Uint8Array {
  const bytes: number[] = []
  let rest = value
  for (; rest >= 0x80; rest >>>= 7) bytes.push((rest & 0x7f) | 0x80)
  bytes.push(rest)
  return Uint8Array.from(bytes)
}
const encoded = (value: number): number[] => Array.from(numberOf(value))
const named = (name: string): number[] => encoded(name.length).concat(Array.from(Buffer.from(name)))
const HEADER_BYTES = 8
/** What `Drop` of the lock calls, see `crates/kernel/ground/src/lock.rs`. */
const REFUSED = "refused"
const STACK = "__stack_pointer"

class Reader {
  readonly bytes: Uint8Array
  readonly end: number
  at: number
  // CI runs this with Node, which knows no fields in the place of parameters.
  constructor(bytes: Uint8Array, at: number, end: number) {
    this.bytes = bytes
    this.at = at
    this.end = end
  }
  get isOver(): boolean {
    return this.at >= this.end
  }
  byte(): number {
    if (this.isOver) throw new Error("the module ends too early")
    return this.bytes[this.at++]!
  }
  /** An unsigned number of up to 32 bits. */
  number(): number {
    let value = 0
    for (let shift = 0; ; shift += 7) {
      const byte = this.byte()
      value |= (byte & 0x7f) << shift
      if ((byte & 0x80) === 0) return value >>> 0
    }
  }
  /** Goes over a number of any size. */
  skipNumber(): void {
    while ((this.byte() & 0x80) !== 0) {}
  }
  skip(bytes: number): void {
    this.at += bytes
  }
  name(): string {
    const length = this.number()
    this.at += length
    return new TextDecoder().decode(this.bytes.subarray(this.at - length, this.at))
  }
  /** What the next so many bytes are. */
  part(): Reader {
    const size = this.number()
    this.at += size
    return new Reader(this.bytes, this.at - size, this.at)
  }
}
interface Section {
  readonly id: number
  readonly start: number
  readonly body: Reader
}
function sectionsOf(bytes: Uint8Array): Section[] {
  const all = new Reader(bytes, HEADER_BYTES, bytes.length)
  const sections: Section[] = []
  while (!all.isOver) {
    const start = all.at
    sections.push({ id: all.byte(), start, body: all.part() })
  }
  return sections
}

interface Import {
  readonly kind: number
  readonly name: string
}
function importOf(from: Reader): Import {
  const name = `${from.name()}.${from.name()}`
  const kind = from.byte()
  if (kind === WasmImportKind.Function) from.number()
  else if (kind === WasmImportKind.Global) from.skip(2)
  else if (kind === WasmImportKind.Memory) skipLimits(from)
  else throw new Error(`the module imports ${name}, and that is of a kind that it has no use for`)
  return { kind, name }
}
const HAS_MAXIMUM = 1
function skipLimits(from: Reader): void {
  const flags = from.byte()
  from.skipNumber()
  if (flags & HAS_MAXIMUM) from.skipNumber()
}
const listOf = <T>(section: Section | undefined, one: (from: Reader) => T): T[] => {
  if (!section) return []
  const { body } = section
  return Array.from({ length: body.number() }, () => one(body))
}

/** Puts in front of a module where it says what kind of memory it imports, in two bytes. A page makes another kind of it there. */
export function withMemoryPlace(module: Uint8Array): Uint8Array {
  const { body } = sectionsOf(module).find(({ id }) => id === WasmSection.Import)!
  for (let left = body.number(); left > 0; left--) {
    const start = body.at
    if (importOf(body).kind !== WasmImportKind.Memory) continue
    const from = new Reader(module, start, body.at)
    from.name()
    from.name()
    from.byte()
    if (body.at - from.at !== LIMITS_BYTES) break
    return Buffer.concat([Uint8Array.of(from.at & 0xff, from.at >> 8), module])
  }
  throw new Error("the module does not import a memory as it should")
}

const NAMES = "name"
const FUNCTION_NAMES = 1
const GLOBAL_NAMES = 7
interface Names {
  readonly functions: ReadonlyMap<number, string>
  readonly globals: ReadonlyMap<number, string>
}
function namesOf(sections: readonly Section[]): Names {
  const named = new Map<number, ReadonlyMap<number, string>>()
  for (const { id, body } of sections) {
    if (id !== WasmSection.Custom || body.name() !== NAMES) continue
    while (!body.isOver) {
      const kind = body.byte()
      const part = body.part()
      if (kind !== FUNCTION_NAMES && kind !== GLOBAL_NAMES) continue
      named.set(
        kind,
        new Map(Array.from({ length: part.number() }, () => [part.number(), part.name()] as const)),
      )
    }
  }
  return {
    functions: named.get(FUNCTION_NAMES) ?? new Map(),
    globals: named.get(GLOBAL_NAMES) ?? new Map(),
  }
}

/** Sections that no module of the kernel has, and what each would mean. */
const FORBIDDEN: Readonly<Record<number, string>> = {
  [WasmSection.Table]: "a table of functions",
  [WasmSection.Memory]: "a memory of its own",
  [WasmSection.Start]: "something to do before the first call",
  [WasmSection.Element]: "a table of functions",
  [WasmSection.Data]: "data of its own",
  [WasmSection.DataCount]: "data of its own",
  [WasmSection.Tag]: "exceptions",
}

/** Goes over the code of a function, and refuses what it does not know. */
function walk(code: Reader, uses: (global: number) => void): void {
  for (let groups = code.number(); groups > 0; groups--) {
    code.number()
    code.byte()
  }
  while (!code.isOver) step(code, uses)
}
const PLAIN: ReadonlySet<number> = new Set([
  WasmOp.Unreachable,
  WasmOp.Nop,
  WasmOp.Else,
  WasmOp.End,
  WasmOp.Return,
  WasmOp.Drop,
  WasmOp.Select,
])
/** One number follows: a type, a label, a function, a local or a memory. */
const ONE_NUMBER: ReadonlySet<number> = new Set([
  WasmOp.Block,
  WasmOp.Loop,
  WasmOp.If,
  WasmOp.Br,
  WasmOp.BrIf,
  WasmOp.Call,
  WasmOp.LocalGet,
  WasmOp.LocalSet,
  WasmOp.LocalTee,
  WasmOp.MemorySize,
  WasmOp.I32Const,
  WasmOp.I64Const,
])
const LONG_BYTES = 8
const VECTOR_BYTES = 16
function step(code: Reader, uses: (global: number) => void): void {
  const op = code.byte()
  if (PLAIN.has(op) || (op >= WasmOp.NumericFirst && op <= WasmOp.NumericLast)) return
  if (ONE_NUMBER.has(op)) return code.skipNumber()
  if (op === WasmOp.GlobalGet || op === WasmOp.GlobalSet) return uses(code.number())
  if (op >= WasmOp.LoadFirst && op <= WasmOp.StoreLast) return skipPlace(code)
  if (op === WasmOp.F64Const) return code.skip(LONG_BYTES)
  if (op === WasmOp.SelectTyped) return code.skip(code.number())
  if (op === WasmOp.BrTable) return skipLabels(code)
  if (op === WasmOp.PrefixMisc) return misc(code)
  if (op === WasmOp.PrefixSimd) return simd(code)
  if (op === WasmOp.PrefixAtomic) return atomic(code)
  throw new Error(
    `the module has the instruction 0x${op.toString(16)}, which nobody has allowed. An exception that is caught would keep a Worker that has to end`,
  )
}
/** How an address is aligned, and what is added to it. */
function skipPlace(code: Reader): void {
  code.skipNumber()
  code.skipNumber()
}
function skipLabels(code: Reader): void {
  for (let left = code.number() + 1; left > 0; left--) code.skipNumber()
}
function misc(code: Reader): void {
  const op = code.number()
  if (op <= WasmMisc.TruncSatLast) return
  if (op === WasmMisc.MemoryFill) return code.skipNumber()
  if (op === WasmMisc.MemoryCopy) return skipPlace(code)
  throw new Error(`the module has the instruction 0xfc ${op}, which nobody has allowed`)
}
function simd(code: Reader): void {
  const op = code.number()
  if (op <= WasmSimd.MemoryLast || op === WasmSimd.LoadZero32 || op === WasmSimd.LoadZero64)
    return skipPlace(code)
  if (op === WasmSimd.V128Const || op === WasmSimd.Shuffle) return code.skip(VECTOR_BYTES)
  if (op >= WasmSimd.LaneFirst && op <= WasmSimd.LaneLast) return code.skip(1)
  if (op >= WasmSimd.LoadLaneFirst && op <= WasmSimd.LoadLaneLast) {
    skipPlace(code)
    return code.skip(1)
  }
  if (op > WasmSimd.Last)
    throw new Error(`the module has the instruction 0xfd ${op}, which nobody has allowed`)
}
function atomic(code: Reader): void {
  const op = code.number()
  if (op === WasmAtomic.Wait32 || op === WasmAtomic.Wait64)
    throw new Error("the module waits, and only JavaScript may do that")
  if (op === WasmAtomic.Fence) return code.skip(1)
  if (op > WasmAtomic.RmwLast)
    throw new Error(`the module has the instruction 0xfe ${op}, which nobody has allowed`)
  skipPlace(code)
}

/** The module as a page gets it. Throws when it has something that it must not have. */
export function finishModule(
  name: string,
  bytes: Uint8Array,
  allowed: Allowed,
): Uint8Array<ArrayBuffer> {
  const sections = sectionsOf(bytes)
  const { functions, globals } = namesOf(sections)
  const refuse = (why: string): never => {
    throw new Error(`${name} has ${why}`)
  }
  const find = (id: number): Section | undefined => sections.find((section) => section.id === id)
  for (const { id } of sections) if (FORBIDDEN[id]) refuse(FORBIDDEN[id])
  if (functions.size === 0)
    refuse("no names, so nobody can say whether a stack is among its variables")

  const imports = listOf(find(WasmSection.Import), importOf)
  const isAllowed = (one: string): boolean =>
    allowed.imports.includes(one) || allowed.imports.includes(`${one.slice(0, one.indexOf("."))}.*`)
  for (const { name: one } of imports) {
    if (one.startsWith(`${REFUSED}.`)) refuse(`a path on which ${one.slice(REFUSED.length + 1)}`)
    if (!isAllowed(one)) refuse(`the import ${one}, which nobody has allowed`)
  }
  const first = imports.filter(({ kind }) => kind === WasmImportKind.Global).length
  const isVariable = listOf(find(WasmSection.Global), (from) => {
    from.byte()
    const mutable = from.byte() === WasmMutability.Var
    while (from.byte() !== WasmOp.End) from.skipNumber()
    return mutable
  })
  isVariable.forEach((mutable, index) => {
    const variable = globals.get(first + index)
    if (mutable && variable !== STACK && !allowed.variables.includes(variable ?? ""))
      refuse(`a variable of its own, ${variable ?? "without a name"}`)
  })
  const code = find(WasmSection.Code)
  const firstFunction = imports.filter(({ kind }) => kind === WasmImportKind.Function).length
  let index = firstFunction
  const users = new Set<string>()
  listOf(code, (from) => {
    const own = functions.get(index++) ?? "one without a name"
    walk(from.part(), (global) => {
      if (globals.get(global) === STACK) users.add(own)
    })
  })
  if (users.size > 0)
    refuse(`functions that use a stack in memory: ${Array.from(users).join(", ")}`)
  return withoutCustom(bytes, sections)
}
function withoutCustom(bytes: Uint8Array, sections: readonly Section[]): Uint8Array<ArrayBuffer> {
  const kept = sections
    .filter(({ id }) => id !== WasmSection.Custom)
    .map(({ start, body }) => bytes.subarray(start, body.end))
  return new Uint8Array(Buffer.concat([bytes.subarray(0, HEADER_BYTES), ...kept]))
}

/** A section with this at the end of its list. */
function withOneMore(section: Section, one: readonly number[]): Uint8Array {
  const { bytes, end, at } = section.body
  const from = new Reader(bytes, at, end)
  const count = from.number() + 1
  return sectionOf(section.id, encoded(count), bytes.subarray(from.at, end), one)
}
function sectionOf(id: number, ...parts: readonly ArrayLike<number>[]): Uint8Array {
  const body = Buffer.concat(parts.map((part) => Uint8Array.from(part)))
  return Buffer.concat([Uint8Array.of(id), numberOf(body.length), body])
}
interface Exported {
  readonly kind: number
  readonly name: string
  readonly index: number
}
const exportOf = (from: Reader): Exported => ({
  name: from.name(),
  kind: from.byte(),
  index: from.number(),
})
/** The results of a type, as bytes. */
function resultsOf(from: Reader): readonly number[] {
  if (from.byte() !== WASM_FUNC_TYPE) throw new Error("the module has a type that is no function's")
  from.skip(from.number())
  return Array.from({ length: from.number() }, () => from.byte())
}
/** Goes over the variables of a function, and answers where its instructions begin. */
function skipLocals(body: Reader): number {
  for (let groups = body.number(); groups > 0; groups--) {
    body.number()
    body.byte()
  }
  return body.at
}
/**
 * Puts a net under each function that a program calls: an exception of JavaScript that comes out of it goes to `CUT_OFF`, which
 * traps, see `guarded` in `kernel/core/module-shape.ts`. The compiler cannot be asked for this. It is done after everything was looked at,
 * so the module itself still catches nothing.
 */
export function withNet(module: Uint8Array): Uint8Array {
  const sections = sectionsOf(module)
  const find = (id: number): Section => {
    const found = sections.find((section) => section.id === id)
    if (!found) throw new Error("the module offers no calls")
    return { ...found, body: new Reader(module, found.body.at, found.body.end) }
  }
  const types = listOf(find(WasmSection.Type), resultsOf)
  const typeOf = listOf(find(WasmSection.Function), (from) => from.number())
  const first = listOf(find(WasmSection.Import), importOf).filter(
    ({ kind }) => kind === WasmImportKind.Function,
  ).length
  const offered = listOf(find(WasmSection.Export), exportOf).filter(
    ({ kind }) => kind === WasmImportKind.Function,
  )
  const end = offered.find(({ name }) => name === CUT_OFF)
  if (!end) throw new Error(`the module has no ${CUT_OFF}`)
  const calls = new Set(offered.filter((one) => one !== end).map(({ index }) => index))
  let index = first
  const bodies = listOf(find(WasmSection.Code), (from) => {
    const body = from.part()
    const whole = module.subarray(body.at, body.end)
    const own = index++
    if (!calls.has(own)) return Buffer.concat([numberOf(whole.length), whole])
    const [result, ...others] = types[typeOf[own - first]!]!
    if (result === undefined || others.length > 0)
      throw new Error("a call has one result, as the program knows it")
    const locals = module.subarray(body.at, skipLocals(body))
    const code = Array.from(module.subarray(body.at, body.end - 1))
    const caught: number[] = [WasmOp.Call, ...encoded(end.index), WasmOp.Unreachable]
    const inNet = Uint8Array.from(guarded(code, result, caught).concat(WasmOp.End))
    return Buffer.concat([numberOf(locals.length + inNet.length), locals, inNet])
  })
  const tag = [WASM_FUNC_TYPE, 1, WasmValType.ExternRef, 0]
  const [space, name] = THROWN
  const thrown = named(space).concat(named(name), WasmImportKind.Tag, 0, encoded(types.length))
  const changed: Readonly<Record<number, () => Uint8Array>> = {
    [WasmSection.Type]: () => withOneMore(find(WasmSection.Type), tag),
    [WasmSection.Import]: () => withOneMore(find(WasmSection.Import), thrown),
    [WasmSection.Code]: () => sectionOf(WasmSection.Code, numberOf(bodies.length), ...bodies),
  }
  const parts = sections.map(
    ({ id, start, body }) => changed[id]?.() ?? module.subarray(start, body.end),
  )
  return Buffer.concat([module.subarray(0, HEADER_BYTES), ...parts])
}
