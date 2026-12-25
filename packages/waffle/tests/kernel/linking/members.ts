/** A core and a library, written by hand: small, with everything that gets another number when they are joined. */
import {
  FUNCREF,
  I32,
  i32,
  Kind,
  Misc,
  name,
  Op,
  Section,
  u32,
} from "../../../kernel/worker/wasm-code.ts"
import type { LinkMemberSource } from "../../../link/index.ts"

const HEADER = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]
const FUNCTION_TYPE = 0x60
const [CONSTANT, MUTABLE] = [0, 1]
const HAS_MAXIMUM = 1
const PAGE = 65536
const PASSIVE = 1
/** "abc" */
const TEXT = [97, 98, 99]
/** Types of the core, by their numbers. */
enum CoreType {
  PLAIN,
  TWO_IN_ONE_OUT,
  ONE_IN_ONE_OUT,
  ONE_IN,
}

const vector = (entries: readonly (readonly number[])[]): number[] =>
  u32(entries.length).concat(entries.flat())
const section = (id: Section, content: readonly number[]): number[] =>
  [id as number].concat(u32(content.length), content)
const type = (params: readonly number[], results: readonly number[] = []): number[] =>
  [FUNCTION_TYPE].concat(u32(params.length), params, u32(results.length), results)
const imported = (module: string, field: string, what: readonly number[]): number[] =>
  name(module).concat(name(field), what)
const exported = (field: string, kind: Kind, index: number): number[] =>
  name(field).concat(kind, u32(index))
const constant = (value: number): number[] => [Op.I32_CONST].concat(i32(value))
const code = (...instructions: readonly number[]): number[] =>
  u32(instructions.length + 2).concat(0, instructions, Op.END)
const call = (index: number): number[] => [Op.CALL].concat(u32(index))
const global = (mutable: number, value: number): number[] =>
  [I32, mutable].concat(constant(value), Op.END)
const STORE = [0x36, 2, 0]
const LOAD = [0x28, 2, 0]
/** Tells the test a number. */
const tell = (what: readonly number[]): number[] => what.concat(call(1))

export interface CoreShape {
  /** Where the library's memory begins, or 0 when there is none. */
  readonly reserves?: number
  /** Each library gets what follows the memory of the one before it. */
  readonly grows?: boolean
  /** The most entries that its table may have. */
  readonly most?: number
  readonly forks?: boolean
  /** It has a function `triple` as its libraries have, which doubles. */
  readonly triples?: boolean
  /** The address of what its libraries call `shared`. */
  readonly shared?: number
}
/** Imports `host.check` and `host.tell`. Its table has `double` at 1, and room for one more. */
export function core({
  reserves = 1024,
  grows = false,
  most,
  forks = false,
  triples = false,
  shared = 64,
}: CoreShape = {}): Uint8Array<ArrayBuffer> {
  const NEXT = 2
  const imports = [
    imported("host", "check", [Kind.FUNCTION, CoreType.PLAIN]),
    imported("host", "tell", [Kind.FUNCTION, CoreType.ONE_IN]),
  ]
  // In the place of `check`, so no number changes.
  if (forks) imports[0] = imported("runtime_proc", "fork_reserve", [Kind.FUNCTION, CoreType.PLAIN])
  return new Uint8Array(
    HEADER.concat(
      section(
        Section.TYPE,
        vector([type([]), type([I32, I32], [I32]), type([I32], [I32]), type([I32])]),
      ),
      section(Section.IMPORT, vector(imports)),
      section(Section.FUNCTION, [4, CoreType.TWO_IN_ONE_OUT, CoreType.ONE_IN_ONE_OUT, 0, 0]),
      section(
        Section.TABLE,
        [1, FUNCREF].concat(most === undefined ? [0, 3] : [HAS_MAXIMUM, 3].concat(u32(most))),
      ),
      section(Section.MEMORY, [1, 0, 1]),
      section(
        Section.GLOBAL,
        vector([global(MUTABLE, PAGE), global(CONSTANT, shared), global(MUTABLE, reserves)]),
      ),
      section(
        Section.EXPORT,
        vector([
          exported(triples ? "triple" : "again", Kind.FUNCTION, 3),
          exported("check", Kind.FUNCTION, 0),
          exported("memory", Kind.MEMORY, 0),
          exported("__indirect_function_table", Kind.TABLE, 0),
          exported("__stack_pointer", Kind.GLOBAL, 0),
          exported("shared", Kind.GLOBAL, 1),
          exported("reserve", Kind.FUNCTION, 2),
          exported("double", Kind.FUNCTION, 3),
          exported("_start", Kind.FUNCTION, 4),
          exported("prepare", Kind.FUNCTION, 5),
        ]),
      ),
      section(Section.ELEMENT, [1, 0].concat(constant(1), Op.END, vector([u32(3)]))),
      section(
        Section.CODE,
        vector([
          code(
            ...tell([Op.LOCAL_GET, 0]),
            ...tell([Op.LOCAL_GET, 1]),
            Op.GLOBAL_GET,
            NEXT,
            Op.GLOBAL_GET,
            NEXT,
            ...(grows ? [Op.LOCAL_GET, 0, Op.I32_ADD] : []),
            Op.GLOBAL_SET,
            NEXT,
          ),
          code(Op.LOCAL_GET, 0, ...constant(2), 0x6c),
          // The program proper: calls what the library has put into `shared`.
          code(
            ...tell(constant(100)),
            ...tell(
              constant(21).concat(constant(64), LOAD, Op.CALL_INDIRECT, CoreType.ONE_IN_ONE_OUT, 0),
            ),
          ),
          code(...tell(constant(1))),
        ]),
      ),
      section(Section.DATA, vector([[0].concat(constant(64), Op.END, vector([[9], [9]]))])),
      section(Section.CUSTOM, name("name")),
      section(Section.CUSTOM, name("kept").concat(1, 2, 3)),
    ),
  )
}

export interface LibraryShape {
  /** The name of a function of the host that the core doesn't import. */
  readonly asks?: string
  readonly alignment?: number
  /** The same for its part of the table, as a power of 2. */
  readonly tableAlignment?: number
  /** It puts its data into the memory itself, in `fill`. */
  readonly fills?: boolean
  /** The engine should call this function of it first, by its number. */
  readonly start?: number
}
/** Its function `fill`, by its number. */
export const FILL = 8
/**
 * Has 32 bytes: "abc" at 4, the address of its `triple` at 8, and that of its data at 12. It takes the addresses of the
 * core's `double`, which is in the table, of its own `triple`, which is there too, and of `reserve`, which isn't.
 */
export function library({
  asks,
  alignment = 4,
  tableAlignment = 0,
  fills = false,
  start,
}: LibraryShape = {}): Uint8Array<ArrayBuffer> {
  // In another order than the core has them.
  const [ONE, TELL, PLAIN] = [0, 1, 2]
  const imports = [
    imported("env", "check", [Kind.FUNCTION, PLAIN]),
    imported("host", "tell", [Kind.FUNCTION, TELL]),
    imported("env", "double", [Kind.FUNCTION, ONE]),
    imported("env", "triple", [Kind.FUNCTION, ONE]),
    asks
      ? imported("other", asks, [Kind.FUNCTION, ONE])
      : imported("env", "double", [Kind.FUNCTION, ONE]),
    imported("env", "memory", [Kind.MEMORY, 0, 1]),
    imported("env", "__indirect_function_table", [Kind.TABLE, FUNCREF, 0, 1]),
    imported("env", "__memory_base", [Kind.GLOBAL, I32, CONSTANT]),
    imported("env", "__table_base", [Kind.GLOBAL, I32, CONSTANT]),
    imported("env", "__stack_pointer", [Kind.GLOBAL, I32, MUTABLE]),
    imported("GOT.mem", "shared", [Kind.GLOBAL, I32, MUTABLE]),
    imported("GOT.func", "double", [Kind.GLOBAL, I32, MUTABLE]),
    imported("GOT.func", "triple", [Kind.GLOBAL, I32, MUTABLE]),
    imported("GOT.func", "reserve", [Kind.GLOBAL, I32, MUTABLE]),
  ]
  const [MEMORY_BASE, TABLE_BASE, STACK, SHARED, DOUBLE, TRIPLE, RESERVE, ITS_DATA, COUNT] = [
    0, 1, 2, 3, 4, 5, 6, 7, 8,
  ]
  const from = (base: number, offset: number): number[] =>
    [Op.GLOBAL_GET, base].concat(constant(offset), Op.I32_ADD)
  return new Uint8Array(
    HEADER.concat(
      section(Section.CUSTOM, name("dylink.0").concat(1, 4, 32, alignment, 2, tableAlignment)),
      section(Section.TYPE, vector([type([I32], [I32]), type([I32]), type([])])),
      section(Section.IMPORT, vector(imports)),
      section(Section.FUNCTION, [4, ONE, PLAIN, PLAIN, PLAIN]),
      section(
        Section.GLOBAL,
        vector([[I32, CONSTANT].concat(from(MEMORY_BASE, 4), Op.END), global(MUTABLE, 7)]),
      ),
      section(
        Section.EXPORT,
        vector([
          exported("triple", Kind.FUNCTION, 5),
          exported("__wasm_apply_data_relocs", Kind.FUNCTION, 6),
          exported("construct", Kind.FUNCTION, 7),
          exported("fill", Kind.FUNCTION, FILL),
        ]),
      ),
      start === undefined ? [] : section(Section.START, u32(start)),
      section(
        Section.ELEMENT,
        [1, 0, Op.GLOBAL_GET, TABLE_BASE, Op.END].concat(vector([u32(0), u32(5)])),
      ),
      fills ? section(Section.DATA_COUNT, [1]) : [],
      section(
        Section.CODE,
        vector([
          code(Op.LOCAL_GET, 0, ...constant(3), 0x6c),
          code(
            ...from(MEMORY_BASE, 8),
            Op.GLOBAL_GET,
            TRIPLE,
            ...STORE,
            ...from(MEMORY_BASE, 12),
            Op.GLOBAL_GET,
            ITS_DATA,
            ...STORE,
          ),
          code(
            ...call(0),
            ...tell([Op.GLOBAL_GET, MEMORY_BASE]),
            ...tell([Op.GLOBAL_GET, TABLE_BASE]),
            ...tell([Op.GLOBAL_GET, STACK]),
            ...tell([Op.GLOBAL_GET, ITS_DATA].concat(LOAD)),
            ...tell(from(MEMORY_BASE, 12).concat(LOAD)),
            ...tell([Op.GLOBAL_GET, DOUBLE]),
            ...tell([Op.GLOBAL_GET, TRIPLE]),
            ...tell([Op.GLOBAL_GET, RESERVE]),
            ...tell(constant(4).concat(call(2))),
            ...tell(constant(4).concat(call(3))),
            ...tell(constant(4).concat(call(4))),
            // A block with parameters has the number of a type.
            ...tell(constant(6).concat(Op.BLOCK, ONE, call(3), Op.END)),
            ...tell(constant(4).concat(Op.GLOBAL_GET, DOUBLE, Op.CALL_INDIRECT, ONE, 0)),
            ...tell([Op.GLOBAL_GET, COUNT]),
            // `shared` gets the address of `triple`, for the program to call.
            Op.GLOBAL_GET,
            SHARED,
            Op.GLOBAL_GET,
            TRIPLE,
            ...STORE,
          ),
          fills
            ? code(
                ...from(MEMORY_BASE, 4),
                ...constant(0),
                ...constant(TEXT.length),
                Op.MISC,
                Misc.MEMORY_INIT,
                0,
                0,
              )
            : code(),
        ]),
      ),
      section(
        Section.DATA,
        vector([
          fills
            ? [PASSIVE].concat(TEXT.length, TEXT)
            : [0].concat(from(MEMORY_BASE, 4), Op.END, TEXT.length, TEXT),
        ]),
      ),
    ),
  )
}

const CHECK = { module: "env", name: "check" }
export const member = (
  id: string,
  source: Uint8Array,
  more: Partial<LinkMemberSource> = {},
): LinkMemberSource => ({
  id,
  source,
  cooperative: true,
  checkpoint: CHECK,
  initializeMemory: [],
  initialize: ["construct"],
  ...more,
})
/** What the core has of its own. */
export const coreMember = (source: Uint8Array): LinkMemberSource =>
  member("core", source, {
    checkpoint: { module: "host", name: "tell" },
    initialize: ["prepare"],
  })
