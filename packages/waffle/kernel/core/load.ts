/** Gets the modules of the core ready for a kernel of a certain size. */
import type { KernelLayout } from "../../../../lab/combined/kernel/memory.ts"
import { type CoreModules, MODULES } from "./core.ts"
import { newTables } from "./tables.ts"

/** Gets one of `MODULES`. A page and a process have different ways. */
export type BytesOf = (file: string) => Promise<BufferSource>
type Compiled = Omit<CoreModules, "tables">

export async function compileCore(bytesOf: BytesOf): Promise<Compiled> {
  const [kernel, bridge, sharedBridge] = (await Promise.all(
    MODULES.map(async (file) => WebAssembly.compile(await bytesOf(file))),
  )) as [WebAssembly.Module, WebAssembly.Module, WebAssembly.Module]
  return { kernel, bridge, sharedBridge }
}
export const loadCore = async (bytesOf: BytesOf, at: KernelLayout): Promise<CoreModules> => ({
  ...(await compileCore(bytesOf)),
  tables: newTables(at),
})
/** The bytes that everybody else works on. */
export const wordsOf = ({ tables }: CoreModules): SharedArrayBuffer =>
  tables.buffer as unknown as SharedArrayBuffer
