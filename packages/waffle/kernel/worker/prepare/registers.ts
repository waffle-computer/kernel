/** The globals a Worker can switch between threads. Only the compiler sees these extra exports. */
import { WasmValType } from "../../../memory/wasm-format.ts"
import { Cursor, Kind, name, Section, u32 } from "../wasm-code.ts"
import { type Changeable, changeable, importedMemory, type Module, SHARED } from "./wasm-module.ts"

const PREFIX = "__waffle_register_"
export const registerName = (index: number): string => PREFIX + index

/** Leave a program that already uses these names alone. A guest export never authorizes a switch. */
function usesNames(module: Module): boolean {
  const part = module.part(Section.EXPORT)
  if (!part) return false
  const cursor = new Cursor(module.source, part.from)
  for (let left = cursor.u32(); left > 0; left--) {
    if (cursor.name().startsWith(PREFIX)) return true
    cursor.byte()
    cursor.skip()
  }
  return false
}

/** During preparation, add these to the same export section as the other generated functions. */
export function registerExports(
  module: Module,
  registers: readonly Changeable[],
): number[][] | undefined {
  if (module.count(Section.GLOBAL, Kind.GLOBAL) !== module.count(Section.GLOBAL)) return undefined
  // Copy only values that round-trip exactly. In particular, JS can change the bits of a NaN.
  if (registers.some(({ type: [kind] }) => kind !== WasmValType.I32 && kind !== WasmValType.I64))
    return undefined
  if (usesNames(module)) return undefined
  return registers.map(({ at }, i) => name(registerName(i)).concat(Kind.GLOBAL, u32(at)))
}

/** Packed programs already have the runtime's functions. Only change their export section. */
export function exposeRegisters(module: Module): number | undefined {
  if (!((importedMemory(module)?.flags ?? 0) & SHARED)) return undefined
  const entries = registerExports(module, changeable(module))
  if (entries?.length) module.append(Section.EXPORT, ...entries)
  return entries?.length
}
