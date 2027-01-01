/**
 * Makes one program of a core and its libraries. To the kernel it is a program like any other: one module, one instance, and
 * no JavaScript under anything that waits.
 *
 * What the libraries have comes after what the core has. Where a library lies in the table is known here. Where it lies in
 * memory only the core can say, once it runs. So the data of a library has no address, and `start-function.ts` puts it there.
 */
import {
  checkLinkPlan,
  type CheckedMember,
  type CheckedPlan,
  formatError,
  type LinkPlanSource,
} from "../../link/check.ts"
import { type FunctionSignature, invalid } from "../../link/metadata.ts"
import {
  body,
  Cursor,
  FUNCREF,
  HEADER_BYTES,
  i32,
  Kind,
  name,
  Op,
  Section,
  sections,
  u32,
} from "../worker/wasm-code.ts"
import { type Layout, layOut, type PlacedLibrary } from "./layout.ts"
import { DataKind, ElementKind, type Elements, isActive, type ModuleParts } from "./module-parts.ts"
import { type Numbers, renumbered } from "./renumber.ts"
import { ENTRY, startFunction } from "./start-function.ts"

/** The section with the names of functions, by their numbers. */
const NAMES = "name"
/** Without one of these imports no program forks. */
const FORKS: ReadonlySet<string> = new Set(["fork_reserve", "fork_call"])
const FUNCTION_TYPE = 0x60
const FUNCTIONS = 0
const HAS_MAXIMUM = 1
const MOST_ENTRIES = 2 ** 32 - 1

/** Some bytes of the new file. */
type Piece = ArrayLike<number>

export async function mergeLinked(source: LinkPlanSource): Promise<Uint8Array<ArrayBuffer>> {
  const plan = checkLinkPlan(source)
  const { core } = plan
  if (core.profile.pie) invalid(core.id, "this core runs only in a memory group")
  // The child would run in a new instance without `_start`, which alone says where the libraries lie.
  for (const { id, profile } of [core].concat(plan.libraries))
    if (profile.functionImports.some((entry) => FORKS.has(entry.name)))
      invalid(id, "a program with libraries cannot fork")
  await Promise.all([core].concat(plan.libraries).map(accept))
  return join(plan)
}
/** A number that is too large for its own module names something of the next one in the new module, and no engine sees that. */
async function accept({ id, source }: CheckedMember): Promise<void> {
  try {
    await WebAssembly.compile(source)
  } catch (error) {
    formatError(id, error)
  }
}
function join(plan: CheckedPlan): Uint8Array<ArrayBuffer> {
  const layout = layOut(plan)
  const pieces = [plan.core.source.subarray(0, HEADER_BYTES) as Piece].concat(
    engineSections(layout, startFunction(plan, layout)),
    customSections(layout),
  )
  const merged = new Uint8Array(lengthOf(pieces))
  let at = 0
  for (const piece of pieces) {
    merged.set(piece, at)
    at += piece.length
  }
  return merged
}
const lengthOf = (pieces: readonly Piece[]): number =>
  pieces.reduce((sum, { length }) => sum + length, 0)

/** All that the engine reads, in its order. */
function engineSections(layout: Layout, start: readonly number[]): Piece[] {
  const { core, added, libraries, globals } = layout
  const members = [core].concat(libraries.map(({ parts }) => parts))
  let pieces: Piece[] = []
  const section = (id: Section, count: number, entries: readonly Piece[]): void => {
    if (count === 0) return
    const number = u32(count)
    const head: Piece = [id].concat(u32(number.length + lengthOf(entries)), number)
    pieces = pieces.concat([head], entries)
  }
  const countOf = (id: Section): number =>
    members.reduce((sum, member) => sum + member.count(id), 0)
  const entriesOf = (id: Section): Piece[] => members.map((member) => member.entries(id))

  const types = countOf(Section.TYPE)
  const newTypes = [START_TYPE].concat(added).map(typeOf)
  section(Section.TYPE, types + newTypes.length, entriesOf(Section.TYPE).concat(newTypes))
  const imports = added.map((entry, index) =>
    name(entry.module).concat(name(entry.name), Kind.FUNCTION, u32(types + 1 + index)),
  )
  section(
    Section.IMPORT,
    core.count(Section.IMPORT) + imports.length,
    [core.entries(Section.IMPORT) as Piece].concat(imports),
  )
  section(
    Section.FUNCTION,
    countOf(Section.FUNCTION) + 1,
    [core.entries(Section.FUNCTION) as Piece].concat(libraries.map(typesOfFunctions), [u32(types)]),
  )
  section(Section.TABLE, 1, [tableOf(layout)])
  section(Section.MEMORY, 1, [core.entries(Section.MEMORY)])
  section(
    Section.GLOBAL,
    core.count(Section.GLOBAL) + globals.length,
    [core.entries(Section.GLOBAL) as Piece].concat(globals),
  )
  section(Section.EXPORT, core.count(Section.EXPORT), exportsOf(layout))
  const elements = elementsOf(layout)
  section(Section.ELEMENT, elements.length, elements)
  const data = countOf(Section.DATA)
  if (data > 0) pieces.push([Section.DATA_COUNT].concat(u32(u32(data).length), u32(data)))
  section(
    Section.CODE,
    countOf(Section.CODE) + 1,
    // Its functions stay as they are unless their numbers change.
    [added.length === 0 ? core.entries(Section.CODE) : codeOf(core, layout.coreNumbers)].concat(
      libraries.map(({ parts, numbers }) => codeOf(parts, numbers)),
      [body(start)],
    ),
  )
  section(
    Section.DATA,
    data,
    [core.entries(Section.DATA) as Piece].concat(libraries.flatMap(dataOf)),
  )
  return pieces
}
const START_TYPE: FunctionSignature = { params: [], results: [] }
const typeOf = ({ params, results }: FunctionSignature): number[] =>
  [FUNCTION_TYPE].concat(u32(params.length), params, u32(results.length), results)
const typesOfFunctions = ({ parts, numbers }: PlacedLibrary): number[] =>
  parts.functionTypes().flatMap((type) => u32(type + numbers.types))
function codeOf(parts: ModuleParts, numbers: Numbers): Uint8Array {
  try {
    return renumbered(parts.bytes, parts.part(Section.CODE), numbers)
  } catch (error) {
    return formatError(parts.id, error)
  }
}

/** What only tools read. The names go when the core's functions have got other numbers. */
function customSections({ core, added }: Layout): Piece[] {
  const isKept = (from: number): boolean =>
    added.length === 0 || new Cursor(core.bytes, from).name() !== NAMES
  return sections(core.bytes)
    .filter(({ id, from }) => id === Section.CUSTOM && isKept(from))
    .flatMap(({ from, end }): Piece[] => [
      [Section.CUSTOM as number].concat(u32(end - from)),
      core.bytes.subarray(from, end),
    ])
}

function tableOf({ core, tableSize }: Layout): number[] {
  const { initial, maximum } = core.table()
  if (maximum === undefined) return [FUNCREF, 0].concat(u32(tableSize))
  // The core can still add as many entries as it could alone.
  const most = Math.min(maximum + tableSize - initial, MOST_ENTRIES)
  return [FUNCREF, HAS_MAXIMUM].concat(u32(tableSize), u32(most))
}
/** The core's, except that the program begins somewhere else. */
const exportsOf = ({ core, coreNumbers, start }: Layout): number[][] =>
  core.exports().map(({ name: field, kind, index }) => {
    const same = kind === Kind.FUNCTION ? coreNumbers.functions[index]! : index
    return name(field).concat(kind, u32(field === ENTRY ? start : same))
  })

function elementsOf({ core, coreNumbers, libraries, pointed }: Layout): number[][] {
  const ofLibraries = libraries.flatMap(({ parts, numbers, table }) =>
    parts.elements().map((each) => elementOf(each, table, numbers)),
  )
  const all = core
    .elements()
    .map((each) => elementOf(each, 0, coreNumbers))
    .concat(ofLibraries)
  if (pointed.functions.length > 0)
    all.push(entriesAt(pointed.from).concat(listOf(pointed.functions)))
  return all
}
function elementOf(each: Elements, table: number, { functions }: Numbers): number[] {
  const list = listOf(each.functions.map((old) => functions[old]!))
  return isActive(each.kind)
    ? entriesAt(table + each.offset).concat(list)
    : [each.kind, FUNCTIONS].concat(list)
}
const listOf = (numbers: readonly number[]): number[] =>
  u32(numbers.length).concat(numbers.flatMap((number) => u32(number)))
const entriesAt = (entry: number): number[] =>
  [ElementKind.ACTIVE as number, Op.I32_CONST].concat(i32(entry | 0), Op.END)

const dataOf = ({ parts }: PlacedLibrary): Piece[] =>
  parts
    .data()
    .flatMap(({ bytes }): Piece[] => [
      [DataKind.PASSIVE as number].concat(u32(bytes.length)),
      bytes,
    ])
