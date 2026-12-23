/** Gets the modules of the core ready for a kernel of a certain size. */
import type { KernelLayout } from "../core-ts/combined/kernel/memory.ts"
import { BridgeSection, CORE_FILE, type CoreModules } from "./core.ts"
import { newTables } from "./tables.ts"

/** Gets `CORE_FILE`. A page and a process have different ways. */
export type BytesOf = (file: string) => Promise<BufferSource>
type Compiled = Omit<CoreModules, "tables">

async function bridgeIn(
  kernel: WebAssembly.Module,
  section: BridgeSection,
): Promise<WebAssembly.Module> {
  const [bytes] = WebAssembly.Module.customSections(kernel, section)
  if (!bytes) throw new Error(`the kernel's module has no ${section} in it`)
  return WebAssembly.compile(bytes)
}
export async function compileCore(bytesOf: BytesOf): Promise<Compiled> {
  const kernel = await WebAssembly.compile(await bytesOf(CORE_FILE))
  const [bridge, sharedBridge] = await Promise.all([
    bridgeIn(kernel, BridgeSection.OWN),
    bridgeIn(kernel, BridgeSection.SHARED),
  ])
  return { kernel, bridge, sharedBridge }
}
export const loadCore = async (bytesOf: BytesOf, at: KernelLayout): Promise<CoreModules> => ({
  ...(await compileCore(bytesOf)),
  tables: newTables(at),
})
/** The bytes that everybody else works on. */
export const wordsOf = ({ tables }: CoreModules): SharedArrayBuffer =>
  tables.buffer as unknown as SharedArrayBuffer
