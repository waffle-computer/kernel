/** The globals a Worker can switch between threads. Only the compiler sees these extra exports. */
import { WasmValType } from "../../../memory/wasm-format.ts"
import { Cursor, joined, Kind, name, Section, u32 } from "../wasm-code.ts"
import { changeable, importedMemory, Module, SHARED } from "./wasm-module.ts"

const PREFIX = "__waffle_register_"
export const registerName = (index: number): string => PREFIX + index

/** Leave a program that already uses these names alone. A guest export never authorizes a switch. */
function usesNames(module: Module): boolean {
  const part = module.part(Section.EXPORT)!
  const cursor = new Cursor(module.source, part.from)
  for (let left = cursor.u32(); left > 0; left--) {
    if (cursor.name().startsWith(PREFIX)) return true
    cursor.byte()
    cursor.skip()
  }
  return false
}

/** Works on a prefix through the export section as well as a whole module. */
export function exposeRegisters(module: Module): number | undefined {
  if (!((importedMemory(module)?.flags ?? 0) & SHARED)) return undefined
  if (module.count(Section.GLOBAL, Kind.GLOBAL) !== module.count(Section.GLOBAL)) return undefined
  const registers = changeable(module)
  // Copy only values that round-trip exactly. In particular, JS can change the bits of a NaN.
  if (registers.some(({ type: [kind] }) => kind !== WasmValType.I32 && kind !== WasmValType.I64))
    return undefined
  if (usesNames(module)) return undefined
  const entries = registers.map(({ at }, i) => name(registerName(i)).concat(Kind.GLOBAL, u32(at)))
  if (entries.length) module.append(Section.EXPORT, ...entries)
  return registers.length
}

export function forCompiler(bytes: Uint8Array<ArrayBuffer>, shared: boolean) {
  if (!shared) return { bytes, registers: undefined }
  const module = new Module(bytes)
  const registers = exposeRegisters(module)
  return { bytes: registers ? joined(module.pieces) : bytes, registers }
}
