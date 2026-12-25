/** Where the parts of a core and its libraries go in the module that is made of them. */
import type { CheckedMember, CheckedPlan } from "../../link/check.ts"
import { type FunctionSignature, invalid } from "../../link/metadata.ts"
import { I32, i32, Kind, Op, Section } from "../worker/wasm-code.ts"
import { COMPUTED, type DefinedGlobal, isActive, ModuleParts } from "./module-parts.ts"
import type { Numbers } from "./renumber.ts"

export interface HostFunction extends FunctionSignature {
  readonly module: string
  readonly name: string
}
/** A global that holds an address in the library's memory. */
interface Address {
  readonly global: number
  readonly offset: number
}
export interface PlacedLibrary {
  readonly checked: CheckedMember
  readonly parts: ModuleParts
  readonly numbers: Numbers
  /** Where its part of the table begins. */
  readonly table: number
  /** The global for the beginning of its memory. The program sets this one and `addresses` when it runs. */
  readonly memory: number
  readonly addresses: readonly Address[]
}
export interface Layout {
  readonly core: ModuleParts
  /** Functions of the kernel that a library calls and the core doesn't. They come before all of the core's own. */
  readonly added: readonly HostFunction[]
  readonly coreNumbers: Numbers
  readonly libraries: readonly PlacedLibrary[]
  /** What comes after the core's globals, as it is in the file. */
  readonly globals: readonly (readonly number[])[]
  /** Functions that are in the table only because a library takes their address, and where the first one is. */
  readonly pointed: { readonly functions: readonly number[]; readonly from: number }
  readonly tableSize: number
  /** The number of the function that the program begins with, which is the last one. */
  readonly start: number
}

const ENV = "env"
const ADDRESSES = "GOT.mem"
const MEMORY_BASE = "__memory_base"
const TABLE_BASE = "__table_base"
const PAGE = 65536
const MOST_ENTRIES = 2 ** 32 - 1
/** In C the first entry of the table is the null pointer. */
const FIRST_ENTRY = 1
/** These name the ends of the stack, and may be the ends of the memory. */
const BOUNDS: ReadonlySet<string> = new Set(["__stack_low", "__stack_high"])
enum Changes {
  NEVER = 0,
  MAY = 1,
}

/** A library whose functions have their numbers, and nothing else yet. */
interface Numbered {
  readonly checked: CheckedMember
  readonly parts: ModuleParts
  readonly functions: Uint32Array
  readonly table: number
  readonly types: number
  readonly elements: number
  readonly data: number
}

export function layOut({ core: checked, libraries }: CheckedPlan): Layout {
  const core = new ModuleParts(checked)
  const host = hostFunctions(checked, libraries)
  const coreFunctions = coreNumbers(checked, core, host.all.length)
  const numbered = numberAll(checked, core, coreFunctions, host, libraries)
  const last = numbered.at(-1)
  const end = last ? last.table + entriesOf(last.checked) : core.table().initial
  const pointers = new Pointers(end, filledTable(core, coreFunctions, numbered))
  const globals = new Globals(checked, core)
  const placed = numbered.map((library) =>
    placeGlobals(library, globals, pointers, (name) => coreFunction(checked, coreFunctions, name)),
  )
  const functions = numbered.reduce(
    (sum, { parts }) => sum + parts.count(Section.FUNCTION),
    host.all.length + core.count(Section.FUNCTION),
  )
  return {
    core,
    added: host.all.slice(checked.profile.functionImports.length),
    coreNumbers: {
      functions: coreFunctions,
      globals: Array.from({ length: core.count(Section.GLOBAL) }, (_, same) => same),
      types: 0,
      elements: 0,
      data: 0,
    },
    libraries: placed,
    globals: globals.added,
    pointed: { functions: pointers.added, from: end },
    tableSize: end + pointers.added.length,
    start: functions,
  }
}

interface HostFunctions {
  /** What the core imports, and after that what only its libraries do. */
  readonly all: readonly HostFunction[]
  /** Where each of them is in `all`, by `keyOf`. */
  readonly numbers: ReadonlyMap<string, number>
}
/** Two functions have the same key when they are the same import. */
const keyOf = ({ module, name, params, results }: HostFunction): string =>
  JSON.stringify([module, name, params, results])
function hostFunctions(core: CheckedMember, libraries: readonly CheckedMember[]): HostFunctions {
  const all: HostFunction[] = core.profile.functionImports.slice()
  const numbers = new Map(all.map((own, number) => [keyOf(own), number]))
  for (const wanted of libraries.flatMap(({ profile }) => profile.functionImports)) {
    const key = keyOf(wanted)
    if (wanted.module === ENV || numbers.has(key)) continue
    numbers.set(key, all.length)
    all.push(wanted)
  }
  return { all, numbers }
}

function coreNumbers({ profile }: CheckedMember, core: ModuleParts, imported: number): Uint32Array {
  const before = profile.functionImports.length
  return Uint32Array.from({ length: before + core.count(Section.FUNCTION) }, (_, old) =>
    old < before ? old : old + imported - before,
  )
}
function coreFunction(
  { profile }: CheckedMember,
  numbers: ArrayLike<number>,
  name: string,
): number | undefined {
  const found = profile.functions.get(name)
  return found && numbers[found.index]
}

function numberAll(
  checked: CheckedMember,
  core: ModuleParts,
  coreFunctions: ArrayLike<number>,
  host: HostFunctions,
  libraries: readonly CheckedMember[],
): Numbered[] {
  let table = core.table().initial
  let first = host.all.length + core.count(Section.FUNCTION)
  let types = core.count(Section.TYPE)
  let elements = core.count(Section.ELEMENT)
  let data = core.count(Section.DATA)
  return libraries.map((library) => {
    const parts = new ModuleParts(library)
    const { functionImports, functions: exported } = library.profile
    const imported = functionImports.length
    const functions = Uint32Array.from(
      { length: imported + parts.count(Section.FUNCTION) },
      (_, old) => first + old - imported,
    )
    for (const entry of functionImports)
      functions[entry.index] =
        entry.module === ENV
          ? (coreFunction(checked, coreFunctions, entry.name) ??
            functions[exported.get(entry.name)!.index]!)
          : host.numbers.get(keyOf(entry))!
    table = aligned(table, library)
    const numbered = { checked: library, parts, functions, table, types, elements, data }
    table += entriesOf(library)
    if (table > MOST_ENTRIES) invalid(library.id, "table reservation overflows wasm32")
    first += parts.count(Section.FUNCTION)
    types += parts.count(Section.TYPE)
    elements += parts.count(Section.ELEMENT)
    data += parts.count(Section.DATA)
    return numbered
  })
}
function aligned(entry: number, { profile }: CheckedMember): number {
  const alignment = 2 ** profile.memory!.tableAlignment
  return Math.ceil(Math.max(FIRST_ENTRY, entry) / alignment) * alignment
}
const entriesOf = ({ profile }: CheckedMember): number => profile.memory!.tableSize

/** Which function each entry has when the program begins. A later segment replaces what an earlier one has put there. */
function filledTable(
  core: ModuleParts,
  coreFunctions: ArrayLike<number>,
  libraries: readonly Numbered[],
): ReadonlyMap<number, number> {
  const filled = new Map<number, number>()
  const fill = (from: number, functions: readonly number[], numbers: ArrayLike<number>): void => {
    for (const [index, old] of functions.entries()) filled.set(from + index, numbers[old]!)
  }
  const { initial } = core.table()
  for (const { kind, base, offset, functions } of core.elements()) {
    if (!isActive(kind)) continue
    if (base !== undefined) invalid(core.id, COMPUTED)
    // Alone it would end here. Joined, these entries are a library's.
    if (offset < 0 || offset + functions.length > initial)
      invalid(core.id, "it fills more entries than its table has")
    fill(offset, functions, coreFunctions)
  }
  for (const { parts, functions, table } of libraries)
    for (const each of parts.elements()) fill(table + each.offset, each.functions, functions)
  return filled
}

/** Where each function is in the table. All who take its address get the same one, because C compares them. */
class Pointers {
  readonly added: number[] = []
  private readonly entries = new Map<number, number>()
  constructor(
    private readonly end: number,
    filled: ReadonlyMap<number, number>,
  ) {
    for (const [entry, number] of filled)
      if (!this.entries.has(number)) this.entries.set(number, entry)
  }
  to(number: number): number {
    const known = this.entries.get(number)
    if (known !== undefined) return known
    const entry = this.end + this.added.length
    this.added.push(number)
    this.entries.set(number, entry)
    return entry
  }
}

/** The core's globals, and the ones that its libraries add. */
class Globals {
  readonly added: (readonly number[])[] = []
  private readonly first: number
  private readonly memoryBytes: number
  private readonly named: ReadonlyMap<string, number>
  private readonly own: readonly DefinedGlobal[]
  constructor(
    private readonly checked: CheckedMember,
    core: ModuleParts,
  ) {
    this.own = core.globals()
    this.first = this.own.length
    this.memoryBytes = core.memoryPages() * PAGE
    this.named = new Map(
      core
        .exports()
        .filter(({ kind }) => kind === Kind.GLOBAL)
        .map(({ name, index }) => [name, index]),
    )
  }
  add(changes: Changes, value: number): number {
    this.added.push([I32, changes, Op.I32_CONST].concat(i32(value | 0), Op.END))
    return this.first + this.added.length - 1
  }
  ofCore(name: string): number {
    return this.named.get(name)!
  }
  addressOf(name: string, library: string): number {
    const address = this.own[this.ofCore(name)]!.value >>> 0
    const isInside = BOUNDS.has(name)
      ? address <= this.memoryBytes
      : address !== 0 && address < this.memoryBytes
    if (!isInside)
      invalid(library, `${ADDRESSES}.${name} address is outside ${this.checked.id} memory`)
    return this.add(Changes.MAY, address)
  }
}

function placeGlobals(
  { checked, parts, functions, table, types, elements, data }: Numbered,
  all: Globals,
  pointers: Pointers,
  coreFunctionOf: (name: string) => number | undefined,
): PlacedLibrary {
  const memory = all.add(Changes.MAY, 0)
  const { globalImports, functions: exported } = checked.profile
  const globals = globalImports.map(({ module, name }) => {
    if (module === ADDRESSES) return all.addressOf(name, checked.id)
    if (module !== ENV) {
      const number = coreFunctionOf(name) ?? functions[exported.get(name)!.index]!
      return all.add(Changes.MAY, pointers.to(number))
    }
    if (name === MEMORY_BASE) return memory
    return name === TABLE_BASE ? all.add(Changes.NEVER, table) : all.ofCore(name)
  })
  const addresses: Address[] = []
  for (const { mutable, base, value } of parts.globals()) {
    if (base === undefined) globals.push(all.add(mutable, value))
    else if (globals[base] === memory) {
      const global = all.add(Changes.MAY, 0)
      addresses.push({ global, offset: value })
      globals.push(global)
    } else globals.push(all.add(mutable, table + value))
  }
  const numbers = { functions, globals, types, elements, data }
  return { checked, parts, numbers, table, memory, addresses }
}
