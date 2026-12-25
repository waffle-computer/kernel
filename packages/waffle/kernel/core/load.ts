/** Gets the modules of the core ready for a kernel of a certain size. */
import type { KernelLayout } from "../core-ts/combined/kernel/memory.ts"
import { BRIDGE_SECTION, CORE_FILE, type CoreModules, LANES_FILE } from "./core.ts"
import { newTables } from "./tables.ts"

/** Gets `CORE_FILE` or `LANES_FILE`. A page and a process have different ways. */
export type BytesOf = (file: string) => Promise<BufferSource>
type Compiled = Omit<CoreModules, "tables">

/** A memory of one page or more that no thread shares, as a module says it. The page is written as long as `LIMITS_BYTES` needs. */
const ALONE = Uint8Array.of(0x00, 0x81, 0x80, 0x80, 0x00)
/** What says that a memory is shared, and has one page to 65,536. `scripts/kernel-module.ts` looks that it is that long. */
export const LIMITS_BYTES = ALONE.length
const PLACE_BYTES = 2
/**
 * The two kinds of the small module beside programs. A module has to say whether threads share the memory that it imports, and
 * nothing else in it depends on that. So the file has the one for threads, and the other one is made of it here.
 */
function bridgesIn(kernel: WebAssembly.Module): Promise<WebAssembly.Module[]> {
  const [section] = WebAssembly.Module.customSections(kernel, BRIDGE_SECTION)
  if (!section) throw new Error(`the kernel's module has no ${BRIDGE_SECTION} in it`)
  const shared = new Uint8Array(section, PLACE_BYTES)
  const alone = shared.slice()
  alone.set(ALONE, new DataView(section).getUint16(0, true))
  return Promise.all([alone, shared].map((bytes) => WebAssembly.compile(bytes)))
}
const compileFile = async (bytesOf: BytesOf, file: string): Promise<WebAssembly.Module> =>
  WebAssembly.compile(await bytesOf(file))
export async function compileCore(bytesOf: BytesOf): Promise<Compiled> {
  const kernel = await compileFile(bytesOf, CORE_FILE)
  const [bridge, sharedBridge] = await bridgesIn(kernel)
  return { kernel, bridge: bridge!, sharedBridge: sharedBridge! }
}
export async function loadCore(bytesOf: BytesOf, at: KernelLayout): Promise<CoreModules> {
  return { ...(await compileCore(bytesOf)), tables: newTables(at) }
}
/** The small module for the calls of programs behind lanes. No start loads it: a page needs it with its first such program. */
export const compileForLanes = (bytesOf: BytesOf): Promise<WebAssembly.Module> =>
  compileFile(bytesOf, LANES_FILE)
/** The bytes that everybody else works on. */
export const wordsOf = ({ tables }: CoreModules): SharedArrayBuffer =>
  tables.buffer as unknown as SharedArrayBuffer
