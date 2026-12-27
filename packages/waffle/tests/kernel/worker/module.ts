/** Writes small Wasm modules by hand: valid ones that no compiler makes, and some that are not valid. */
import type { Prepared } from "../../../kernel/worker/first-memory.ts"
import {
  Cursor,
  FUNCREF,
  I32,
  i32,
  Kind,
  name,
  Op,
  Section,
  sections,
  u32,
} from "../../../kernel/worker/wasm-code.ts"

export const I64 = 0x7e
export const EXTERNREF = 0x6f
export const DROP = 0x1a
const FUNCTION_TYPE = 0x60
const MUTABLE = 1
const HAS_MAXIMUM = 1
const SHARED = 2
const MOST_SHARED = 4096
/** A number goes on in the next byte. */
const MORE_BYTES = 0x80
const WASM = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]

export interface Signature {
  readonly params: readonly number[]
  readonly results: readonly number[]
}
export interface Import extends Signature {
  readonly module: string
  readonly name: string
}
export interface Func extends Partial<Signature> {
  readonly locals?: readonly number[]
  readonly code: readonly number[]
  readonly export?: string
}
export interface Shape {
  readonly imports?: readonly Import[]
  readonly functions: readonly Func[]
  readonly pages?: number
  /** Without it the memory has no maximum. */
  readonly most?: number
  /** Threads can share the memory, which is imported then as `env.memory`. Data without an address only. */
  readonly shared?: boolean
  readonly memoryExport?: string
  readonly globals?: readonly (readonly number[])[]
  readonly table?: number
  /** How large the tables after that one are. */
  readonly moreTables?: readonly number[]
  readonly elements?: readonly number[]
  /** Without an address, the program has to put it there itself. */
  readonly data?: readonly { readonly at?: number; readonly bytes: Uint8Array }[]
  readonly exports?: readonly (readonly [string, Kind, number])[]
  readonly start?: number
  readonly customs?: readonly (readonly [string, Uint8Array])[]
}

const signature = ({ params = [], results = [] }: Partial<Signature>): number[] =>
  [FUNCTION_TYPE].concat(u32(params.length), params, u32(results.length), results)
const vector = (entries: readonly (readonly number[])[]): number[] =>
  u32(entries.length).concat(entries.flat())
/** An i32 global that a program can change. */
export const global = (first: number): number[] =>
  [I32, MUTABLE, Op.I32_CONST].concat(i32(first), Op.END)
export const constant = (value: number): number[] => [Op.I32_CONST].concat(i32(value | 0))
export const wide = (value: bigint): number[] => {
  const bytes = [0x42]
  for (let rest = BigInt.asIntN(64, value); ;) {
    const byte = Number(rest & 0x7fn)
    rest >>= 7n
    const done = (rest === 0n && !(byte & 0x40)) || (rest === -1n && (byte & 0x40) !== 0)
    bytes.push(done ? byte : byte | 0x80)
    if (done) return bytes
  }
}
/** An instance of a prepared program, which has a memory of the size that it asks for. */
export const withMemory = (
  { bytes, outside }: Prepared,
  imports: WebAssembly.Imports = {},
): WebAssembly.Instance =>
  new WebAssembly.Instance(new WebAssembly.Module(bytes), {
    ...imports,
    env: { memory: new WebAssembly.Memory(outside!) },
  })
export const call = (func: number): number[] => [Op.CALL].concat(u32(func))

export function build(shape: Shape): Uint8Array<ArrayBuffer> {
  const {
    imports = [],
    functions,
    pages = 1,
    most,
    shared = false,
    memoryExport = "memory",
    globals = [],
    table,
    moreTables = [],
    elements,
    data = [],
    exports = [],
    start,
    customs = [],
  } = shape
  const parts: number[][] = []
  const section = (id: Section, content: readonly number[]): void =>
    void parts.push([id].concat(u32(content.length), content))
  section(Section.TYPE, vector(imports.map(signature).concat(functions.map(signature))))
  const sharedMemory = shared
    ? [
        name("env").concat(
          name("memory"),
          Kind.MEMORY,
          SHARED | HAS_MAXIMUM,
          u32(pages),
          u32(most ?? MOST_SHARED),
        ),
      ]
    : []
  const imported = imports
    .map(({ module, name: field }, i) => name(module).concat(name(field), Kind.FUNCTION, u32(i)))
    .concat(sharedMemory)
  if (imported.length > 0) section(Section.IMPORT, vector(imported))
  section(Section.FUNCTION, vector(functions.map((_, i) => u32(imports.length + i))))
  const tables = table === undefined ? [] : [table].concat(moreTables)
  if (tables.length > 0)
    section(Section.TABLE, vector(tables.map((entries) => [FUNCREF, 0].concat(u32(entries)))))
  if (!shared)
    section(
      Section.MEMORY,
      [1].concat(
        most === undefined ? [0].concat(u32(pages)) : [HAS_MAXIMUM].concat(u32(pages), u32(most)),
      ),
    )
  if (globals.length > 0) section(Section.GLOBAL, vector(globals))
  const named = functions.flatMap((func, i) =>
    func.export === undefined ? [] : [[func.export, Kind.FUNCTION, imports.length + i] as const],
  )
  const memory = memoryExport === "" ? [] : [[memoryExport, Kind.MEMORY, 0] as const]
  section(
    Section.EXPORT,
    vector(
      named
        .concat(memory as never, exports as never)
        .map(([field, kind, index]) => name(field).concat(kind, u32(index))),
    ),
  )
  if (start !== undefined) section(Section.START, u32(start))
  const hasPassive = data.some(({ at }) => at === undefined)
  if (elements)
    section(Section.ELEMENT, [1, 0].concat(constant(0), Op.END, vector(elements.map(u32))))
  if (hasPassive) section(Section.DATA_COUNT, u32(data.length))
  section(
    Section.CODE,
    vector(
      functions.map(({ locals = [], code }) => {
        const body = vector(locals.map((type) => [1, type])).concat(code, Op.END)
        return u32(body.length).concat(body)
      }),
    ),
  )
  const head = parts.flat()
  const chunks: Uint8Array[] = [new Uint8Array(WASM.concat(head))]
  if (data.length > 0) {
    const segments = data.map(({ at, bytes }) => ({
      lead: new Uint8Array(
        (at === undefined ? [1] : [0].concat(constant(at), Op.END)).concat(u32(bytes.length)),
      ),
      bytes,
    }))
    const count = new Uint8Array(u32(data.length))
    chunks.push(
      new Uint8Array(
        [Section.DATA].concat(
          u32(
            segments.reduce(
              (sum, { lead, bytes }) => sum + lead.length + bytes.length,
              count.length,
            ),
          ),
        ),
      ),
      count,
    )
    for (const { lead, bytes } of segments) chunks.push(lead, bytes)
  }
  for (const [field, bytes] of customs)
    chunks.push(
      new Uint8Array([Section.CUSTOM].concat(u32(name(field).length + bytes.length), name(field))),
      bytes,
    )
  const all = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0))
  let at = 0
  for (const chunk of chunks) {
    all.set(chunk, at)
    at += chunk.length
  }
  return all
}

/** `source` with the byte at `at` as two that mean the same, and the size of its section put right. */
export function padded(
  source: Uint8Array<ArrayBuffer>,
  at: number,
): Uint8Array<ArrayBuffer> | undefined {
  const part = sections(source).find(({ from, end }) => at >= from && at < end)
  if (!part || source[at]! >= MORE_BYTES) return undefined
  const size = part.end - part.from
  const bytes = Array.from(source.subarray(0, part.from - u32(size).length)).concat(
    u32(size + 1),
    Array.from(source.subarray(part.from, at)),
    source[at]! | MORE_BYTES,
    0,
    Array.from(source.subarray(at + 1)),
  )
  return new Uint8Array(bytes)
}
/** Where a module says how many memories it has. */
export const memoryAt = (source: Uint8Array): number =>
  sections(source).find(({ id }) => id === Section.MEMORY)!.from

/** The functions that a program imports, with their types. */
export function importsOf(bytes: Uint8Array): Import[] {
  const parts = sections(bytes)
  const part = (id: Section): Cursor | undefined => {
    const found = parts.find((each) => each.id === id)
    return found && new Cursor(bytes, found.from)
  }
  const types: Signature[] = []
  const typeSection = part(Section.TYPE)
  for (let left = typeSection?.u32() ?? 0; left > 0; left--) {
    if (typeSection!.byte() !== FUNCTION_TYPE) return []
    const list = (): number[] =>
      Array.from({ length: typeSection!.u32() }, () => typeSection!.byte())
    types.push({ params: list(), results: list() })
  }
  const found: Import[] = []
  const cursor = part(Section.IMPORT)
  for (let left = cursor?.u32() ?? 0; left > 0; left--) {
    const [module, field] = [cursor!.name(), cursor!.name()]
    if (cursor!.byte() !== Kind.FUNCTION) return found
    found.push({ module, name: field, ...types[cursor!.u32()]! })
  }
  return found
}
