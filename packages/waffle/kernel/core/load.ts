/** Gets the modules of a core ready for a kernel of a certain size, in a page or in Bun. */
import type { KernelLayout } from "../../../../lab/combined/kernel/memory.ts"
import { buildOf, type CoreModules, MODULES, Core } from "./core.ts"
import { newTables } from "./tables.ts"

/** Who answers the calls that programs make most. */
export const TYPESCRIPT = "typescript"
export type Chosen = Core | typeof TYPESCRIPT
export type BytesOf = (path: string) => Promise<BufferSource>
/** `bytesOf` gets a file of the build, by its path below `out/`. Undefined for TypeScript, which needs nothing. */
export async function loadCore(
  chosen: string | undefined,
  at: KernelLayout,
  bytesOf: BytesOf,
): Promise<CoreModules | undefined> {
  const modules = await compileCore(chosen, bytesOf)
  return modules && { ...modules, tables: newTables(at) }
}
export async function compileCore(
  chosen: string | undefined,
  bytesOf: BytesOf,
): Promise<Omit<CoreModules, "tables"> | undefined> {
  if (!chosen || chosen === TYPESCRIPT) return undefined
  if (chosen !== Core.RUST && chosen !== Core.CHECKED)
    throw new Error(`no core is called ${chosen}`)
  const [kernel, bridge, sharedBridge] = (await Promise.all(
    MODULES.map(async (name) =>
      WebAssembly.compile(await bytesOf(`${buildOf(chosen)}/${name}.wasm`)),
    ),
  )) as [WebAssembly.Module, WebAssembly.Module, WebAssembly.Module]
  return { kernel, bridge, sharedBridge }
}
/** The bytes that everybody else works on. */
export const wordsOf = ({ tables }: CoreModules): SharedArrayBuffer =>
  tables.buffer as unknown as SharedArrayBuffer
