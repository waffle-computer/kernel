/** What `prepare.ts` does for a program with threads, whose memory is not its own. */
import {
  admittedMaximumPages,
  PROGRAM_MAX_MEMORY_PAGES,
} from "../../../memory/shared-memory-limits.ts"
import {
  Additions,
  afterStart,
  CLEAR_TYPE,
  clearBody,
  counter,
  FIRST_ENTRY,
  gettersOf,
  GROW_TYPE,
  LATER_ENTRY,
  longWork,
  NO_LOCALS,
  resetBody,
  SIZE_TYPE,
  throughTable,
  WAKE_TYPE,
} from "./added-functions.ts"
import {
  CLEAR,
  GROW,
  type InPieces,
  RESET,
  SIZE,
  SIZE_CALLS,
  SizeCall,
  START,
} from "../first-memory.ts"
import type { registerExports } from "./registers.ts"
import { rewriteCode, shares } from "./rewrite-code.ts"
import {
  body,
  Cursor,
  fail,
  FUNCREF,
  get,
  HAS_MAXIMUM,
  Kind,
  name,
  Op,
  Section,
  u32,
} from "../wasm-code.ts"
import {
  changeable,
  exportedFunction,
  firstMemory,
  type Imported,
  importedMemory,
  Module,
  SHARED,
  smallTables,
  takeAnyMemory,
} from "./wasm-module.ts"

export const SIZE_CALL_COUNT = 3
/** With `SizeCall.PAUSE`. */
const ALL_SIZE_CALLS = 4
/** Whether the program imports a memory that its threads share. */
export const sharesMemory = (source: Uint8Array): boolean =>
  ((importedMemory(new Module(source))?.flags ?? 0) & SHARED) !== 0
/**
 * Each thread must start as if the engine had made a fresh instance. In programs of ours the start function only
 * fills the memory, so the kernel calls it for the first one. What it does in a program from outside nobody knows. There
 * it runs as a part of each thread, before anything else, where it can be stopped.
 */
export function prepareShared(
  module: Module,
  imported: Imported,
  checked: boolean,
  strict: boolean,
  expose?: typeof registerExports,
): InPieces {
  const { source } = module
  const code = module.part(Section.CODE)
  if (!code || module.part(Section.MEMORY)) fail("it needs one memory")
  if (!(imported.flags & SHARED)) fail("an imported memory that is not shared")
  const { initial: pages, most: declared = 0 } = imported
  const most = admittedMaximumPages(pages, declared)
  if (most === undefined) fail(`a shared memory that begins with ${pages} pages`)
  // The kernel would call it outside of any process.
  if (strict && exportedFunction(module, START) !== undefined) fail(`an export named ${START}`)
  const table = module.count(Section.TABLE, Kind.TABLE)
  const type = module.count(Section.TYPE)
  const size = module.count(Section.FUNCTION, Kind.FUNCTION)
  const [grow, reset, clear, wake, next] = [size + 1, size + 2, size + 3, size + 4, size + 5]
  const [growType, clearType, wakeType, nextType] = [type + 1, type + 2, type + 3, type + 4]
  const call = (func: number): number[] => [Op.CALL].concat(u32(func))
  const functions = rewriteCode(module, code, {
    replace: shares(call(size), call(grow), call(wake)),
    ...(strict && { work: next, strict }),
  })
  const left = module.count(Section.GLOBAL, Kind.GLOBAL)
  const extra = functions.long
    ? longWork({ work: next, left, unary: growType, table, pause: SizeCall.PAUSE }, nextType)
    : undefined
  const globals = changeable(module).concat(extra?.globals ?? [])
  const registers = expose?.(module, globals)
  const start = module.part(Section.START)
  const added = new Additions(type, size)
  added.add({
    types: [SIZE_TYPE, GROW_TYPE, CLEAR_TYPE, WAKE_TYPE],
    functions: [type, growType, type, clearType, wakeType].map((each) => u32(each)),
    exports: [
      name(SIZE_CALLS).concat(Kind.TABLE, u32(table)),
      name(SIZE).concat(Kind.FUNCTION, u32(size)),
      name(GROW).concat(Kind.FUNCTION, u32(grow)),
      name(RESET).concat(Kind.FUNCTION, u32(reset)),
      name(CLEAR).concat(Kind.FUNCTION, u32(clear)),
    ].concat(
      registers ?? [],
      start && !strict
        ? [name(START).concat(Kind.FUNCTION, u32(new Cursor(source, start.from).u32()))]
        : [],
    ),
    bodies: [
      asks([], throughTable(SizeCall.SIZE, type, table)),
      asks([0], throughTable(SizeCall.GROW, growType, table)),
      resetBody(globals, [Op.I32_CONST, 0]),
      clearBody(),
      asks([0, 1, 2], throughTable(SizeCall.WAKE, wakeType, table)),
    ],
  })
  if (extra) added.add(extra)
  added.add(gettersOf(checked ? globals : [], added.type, added.func))
  if (strict)
    for (const entry of [FIRST_ENTRY, LATER_ENTRY])
      added.add(afterStart(module, entry, added.type, added.func))
  added.putInto(module, functions)
  takeAnyMemory(module, imported)
  // It wakes threads, and the table that this goes through is still empty while the instance is made.
  if (start) module.replace(Section.START, [])
  const tables = addSizeTable(module, functions.growing, strict)
  if (extra) module.append(Section.GLOBAL, ...extra.globals.map(({ first }) => counter(first)))
  // Without an answer there may be some, and where they are is known only when an instance is made.
  const { length } = firstMemory(module, pages) ?? { length: 1 }
  return {
    pieces: module.pieces,
    registers: registers?.length,
    first: {
      pages,
      // The import takes any memory from here on, and says no more what the program has declared.
      ...(most > PROGRAM_MAX_MEMORY_PAGES && { most }),
      from: 0,
      bytes: new Uint8Array(0),
      length,
    },
    outside: undefined,
    // Bytes that the engine itself puts into the memory would be missing in the next run.
    again: !functions.lasting && length === 0,
    shared: true,
    long: functions.long,
    tables,
  }
}
/** Append the table of size calls and account for the program's own tables on admission. */
function addSizeTable(module: Module, growing: ReadonlySet<number>, strict: boolean): number {
  const places = strict ? ALL_SIZE_CALLS : SIZE_CALL_COUNT
  const calls = [FUNCREF, HAS_MAXIMUM, places, places]
  const tables = strict ? smallTables(module, growing) : undefined
  if (tables) module.replace(Section.TABLE, tables.section.concat(new Uint8Array(calls)))
  else module.append(Section.TABLE, calls)
  return tables?.pages ?? 0
}

/** Gives its arguments to a function of the kernel. */
const asks = (args: readonly number[], through: readonly number[]): Uint8Array =>
  body([NO_LOCALS].concat(args.flatMap(get), through, Op.END))
