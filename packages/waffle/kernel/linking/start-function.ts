/** The function that a merged program begins with. */
import { type CheckedMember, type CheckedPlan, RELOCATION } from "../../link/check.ts"
import { get, I32, i32, Misc, Op, u32, VOID } from "../worker/wasm-code.ts"
import type { Layout, PlacedLibrary } from "./layout.ts"
import { DataKind } from "./module-parts.ts"

export const ENTRY = "_start"
const I32_AND = 0x71
const MEMORY = 0
/** Its one local: where the library that it is at begins in memory. */
const BASE = 0
const LOCALS = [1, 1, I32]

const constant = (value: number): number[] => [Op.I32_CONST].concat(i32(value | 0))
const call = (number: number): number[] => [Op.CALL].concat(u32(number))
const at = (offset: number): number[] => get(BASE).concat(constant(offset), Op.I32_ADD)
/** Ends the program when the number on the stack isn't 0. */
const STOP_IF: readonly number[] = [Op.IF, VOID, Op.UNREACHABLE, Op.END]

/**
 * First what the core wants to have called. Then each library in turn gets its memory from the core, its data, and its own
 * calls. The program itself comes last, so a library can wait in here, or be stopped by a signal, as anywhere else.
 */
export function startFunction(
  { core, reserve }: CheckedPlan,
  { coreNumbers, libraries }: Layout,
): number[] {
  const numberOf = (name: string): number =>
    coreNumbers.functions[core.profile.functions.get(name)!.index]!
  return LOCALS.concat(
    stagesOf(core, coreNumbers.functions),
    libraries.flatMap((library) =>
      placing(library, numberOf(reserve)).concat(
        ownStart(library),
        stagesOf(library.checked, library.numbers.functions),
      ),
    ),
    call(numberOf(ENTRY)),
    Op.END,
  )
}

/** `wasm-ld` makes one that clears memory or puts addresses into globals. An engine calls it after it has copied the data. */
const ownStart = ({ checked, numbers }: PlacedLibrary): number[] =>
  checked.profile.start === undefined ? [] : call(numbers.functions[checked.profile.start]!)

function stagesOf(member: CheckedMember, functions: ArrayLike<number>): number[] {
  const { profile, automaticRelocation, initializeMemory, initialize } = member
  return (automaticRelocation ? [RELOCATION] : [])
    .concat(initializeMemory, initialize)
    .flatMap((name) => call(functions[profile.functions.get(name)!.index]!))
}

/** Gets memory for a library and puts its data there. The engine stops the program when that would be outside the memory. */
function placing({ checked, parts, numbers, memory, addresses }: PlacedLibrary, reserve: number) {
  const { memorySize, memoryAlignment } = checked.profile.memory!
  const alignment = 2 ** memoryAlignment
  const size = Math.max(1, memorySize)
  const asked = constant(size).concat(
    constant(alignment),
    call(reserve),
    Op.LOCAL_TEE,
    BASE,
    Op.I32_EQZ,
    STOP_IF,
    get(BASE),
    constant(alignment - 1),
    I32_AND,
    STOP_IF,
  )
  const cleared = get(BASE).concat(constant(0), constant(size), Op.MISC, Misc.MEMORY_FILL, MEMORY)
  const globals = [{ global: memory, offset: 0 }]
    .concat(addresses)
    .flatMap(({ global, offset }) => at(offset).concat(Op.GLOBAL_SET, u32(global)))
  const data = parts.data().flatMap(({ kind, offset, bytes }, index) => {
    if (kind === DataKind.PASSIVE) return []
    const number = u32(index + numbers.data)
    return at(offset).concat(
      constant(0),
      constant(bytes.length),
      Op.MISC,
      Misc.MEMORY_INIT,
      number,
      MEMORY,
    )
  })
  return asked.concat(cleared, globals, data)
}
