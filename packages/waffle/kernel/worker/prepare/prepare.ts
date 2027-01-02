/**
 * What the kernel adds to a program before it is compiled, so that one instance can run it again and again. In
 * production this belongs in Wafflify, which sees every instruction anyway. No index of the program changes: everything
 * new comes after what is there.
 *
 * A run has a memory size of its own. Wasm memory cannot shrink, so a memory that was used before may be larger than the
 * program expects. `memory.size` and `memory.grow` therefore count in a global, and the real memory grows only when it
 * is too small. What lies between the two sizes is zero when a run begins, and the kernel takes no address there. A stray
 * write of the program itself does not trap there, and the program finds it again when it grows that far. Looking for one
 * at each step would make growing and filling a memory take half as long again.
 *
 * The kernel makes the memory and gives it to the instance, because the part of the core beside the program needs it first.
 * So what the program says about its memory becomes an import. That says the same, and is the first one.
 *
 * One new function gives every global its first value. Another clears memory, and finds by itself where something was
 * written, so nothing depends on how a program uses its stack.
 *
 * A program with threads has a shared memory, which several instances use. So its size is not in a global: the program
 * asks the kernel, and also when it wakes a thread. Its start function fills the memory, and can be called again,
 * because no segment is dropped. The kernel decides how large the memory may become, not the program.
 *
 * What one instruction can move is limited, see `long-work.ts`.
 */
import {
  Additions,
  afterStart,
  CLEAR_TYPE,
  clearBody,
  counter,
  FIRST_ENTRY,
  gettersOf,
  GROW_TYPE,
  growBody,
  longWork,
  NUMBERS,
  resetBody,
  SIZE_TYPE,
  sizeBody,
  throughTable,
  WAKE_TYPE,
} from "./added-functions.ts"
import {
  ASK,
  Ask,
  ASK_COUNT,
  CLEAR,
  GROW,
  PAGES,
  type InPieces,
  type Prepared,
  RESET,
  SIZE,
  SIZE_CALLS,
  SizeCall,
} from "../first-memory.ts"
import { registerExports } from "./registers.ts"
import { prepareShared, SIZE_CALL_COUNT } from "./shared.ts"
import { replaceCode, rewriteCode, shares, sizes } from "./rewrite-code.ts"
import {
  Cursor,
  fail,
  FUNCREF,
  HAS_MAXIMUM,
  I32,
  i32,
  joined,
  Kind,
  limits,
  name,
  Op,
  type Part,
  Section,
  u32,
} from "../wasm-code.ts"
import {
  type Changeable,
  changeable,
  type Defined,
  firstMemory,
  importedMemory,
  importMemory,
  Module,
  SHARED,
  smallTables,
  takeAnyMemory,
} from "./wasm-module.ts"

/** The code of a program with one memory of its own, and that memory. */
function ownMemory(module: Module): { readonly code: Part; readonly memory: Defined } {
  const memory = module.part(Section.MEMORY)
  const code = module.part(Section.CODE)
  if (!memory || !code || module.count(Section.MEMORY, Kind.MEMORY) !== 1)
    fail("it needs one memory of its own")
  const cursor = new Cursor(module.source, memory.from)
  // How many memories there are, which a module may write in more than one byte.
  cursor.skip()
  const { at } = cursor
  const { flags, initial, most } = limits(cursor)
  if (flags & ~HAS_MAXIMUM) fail(flags & SHARED ? "a shared memory" : "a memory of another kind")
  return { code, memory: { initial, maximum: most, at, end: cursor.at } }
}

/**
 * Throws for a program with a memory of another kind, or that has an instruction this file does not know. `checked` adds
 * what a check needs to see every global. `strict` is for a program that nobody vouches for.
 */
export function prepare(source: Uint8Array, checked = false, strict = false): Prepared {
  const { pieces, ...about } = inPieces(source, checked, strict, registerExports)
  return { bytes: joined(pieces), ...about }
}
export function inPieces(
  source: Uint8Array,
  checked = false,
  strict = false,
  expose?: typeof registerExports,
): InPieces {
  const module = new Module(source)
  const imported = importedMemory(module)
  if (imported) return prepareShared(module, imported, checked, strict, expose)
  const { code, memory } = ownMemory(module)
  const { initial, maximum } = memory
  importMemory(module, memory)
  const pages = module.count(Section.GLOBAL, Kind.GLOBAL)
  const type = module.count(Section.TYPE)
  const size = module.count(Section.FUNCTION, Kind.FUNCTION)
  const [grow, reset, clear, work] = [size + 1, size + 2, size + 3, size + 4]
  const table = module.count(Section.TABLE, Kind.TABLE)
  const count = [Op.GLOBAL_GET].concat(u32(pages))
  const functions = rewriteCode(module, code, {
    replace: sizes(count, [Op.CALL].concat(u32(grow))),
    work,
    strict,
  })
  const extra = functions.long
    ? longWork({ work, left: pages + 1, unary: type + 1, table, pause: Ask.PAUSE }, type + 3)
    : undefined
  const pagesNow: Changeable = {
    at: pages,
    type: [I32],
    first: [Op.I32_CONST].concat(i32(initial)),
  }
  const counters = [pagesNow].concat(extra?.globals ?? [])
  const globals = changeable(module).concat(counters)
  const shown = checked ? globals.filter(({ type: [kind] }) => NUMBERS.has(kind)) : []
  const added = new Additions(type, size)
  added.add({
    types: [SIZE_TYPE, GROW_TYPE, CLEAR_TYPE],
    functions: [type, type + 1, type, type + 2].map((each) => u32(each)),
    exports: [
      name(ASK).concat(Kind.TABLE, u32(table)),
      name(PAGES).concat(Kind.GLOBAL, u32(pages)),
      name(SIZE).concat(Kind.FUNCTION, u32(size)),
      name(GROW).concat(Kind.FUNCTION, u32(grow)),
      name(RESET).concat(Kind.FUNCTION, u32(reset)),
      name(CLEAR).concat(Kind.FUNCTION, u32(clear)),
    ],
    bodies: [
      sizeBody(pages),
      growBody(pages, type + 1, table),
      resetBody(globals, count),
      clearBody(),
    ],
  })
  if (extra) added.add(extra)
  added.add(gettersOf(shown, added.type, added.func))
  added.add(afterStart(module, FIRST_ENTRY, added.type, added.func))
  added.putInto(module, functions)
  module.append(Section.GLOBAL, ...counters.map(({ first }) => counter(first)))
  const tables = smallTables(module, functions.growing)
  const asking = new Uint8Array([FUNCREF, HAS_MAXIMUM, ASK_COUNT, ASK_COUNT])
  module.replace(Section.TABLE, tables.section.concat(asking))
  module.replace(Section.START, [])
  const first = firstMemory(module, initial)
  const again = !functions.lasting && first !== undefined
  return {
    pieces: module.pieces,
    first: first ?? { pages: initial, from: 0, bytes: new Uint8Array(0), length: 0 },
    outside: { initial, maximum },
    again,
    shared: false,
    long: functions.long,
    tables: strict ? tables.pages : 0,
  }
}

/**
 * The same for the module with the copies that a fork continues in. An import would change its numbers, so the copies
 * call the program's own functions through a table that it exports.
 */
export function prepareCompanion(source: Uint8Array): Uint8Array<ArrayBuffer> {
  const module = new Module(source)
  const code = module.part(Section.CODE)
  if (!code) fail("a companion without code")
  const table = module.count(Section.TABLE, Kind.TABLE)
  const type = module.count(Section.TYPE)
  const reset = module.count(Section.FUNCTION, Kind.FUNCTION)
  const through = (call: SizeCall): number[] => throughTable(call, type + call, table)
  const imported = importedMemory(module)
  const shared = imported !== undefined && (imported.flags & SHARED) !== 0
  if (shared) takeAnyMemory(module, imported)
  module.append(Section.TYPE, SIZE_TYPE, GROW_TYPE, WAKE_TYPE)
  module.append(Section.FUNCTION, u32(type))
  module.append(Section.TABLE, [FUNCREF, HAS_MAXIMUM, SIZE_CALL_COUNT, SIZE_CALL_COUNT])
  module.append(
    Section.EXPORT,
    name(SIZE_CALLS).concat(Kind.TABLE, u32(table)),
    name(RESET).concat(Kind.FUNCTION, u32(reset)),
  )
  const replace = shared
    ? shares(through(SizeCall.SIZE), through(SizeCall.GROW), through(SizeCall.WAKE))
    : sizes(through(SizeCall.SIZE), through(SizeCall.GROW))
  const functions = rewriteCode(module, code, { replace })
  if (functions.lasting) fail("a companion that changes a table")
  replaceCode(module, functions, [resetBody(changeable(module), [Op.I32_CONST, 0])])
  return joined(module.pieces)
}
