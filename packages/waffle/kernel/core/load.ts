/** Gets the modules of the core ready for a kernel of a certain size. */
import type { KernelLayout } from "../core-ts/combined/kernel/memory.ts"
import type { CoreModules } from "./core.ts"
import { ALONE, BRIDGE_SECTION } from "../abi/module-shape.ts"
import { type BytesOf, CORE_FILE, LANES_FILE } from "./source.ts"
import { type Areas, newTables, type Tables } from "./tables.ts"

type Compiled = Omit<CoreModules, keyof Tables>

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
export async function loadModules(
  bytesOf: BytesOf,
  at: KernelLayout,
  areas: Areas,
): Promise<CoreModules> {
  return { ...(await compileCore(bytesOf)), ...newTables(at, areas) }
}
/** The small module for the calls of programs behind lanes. No start loads it: a page needs it with its first such program. */
export const compileForLanes = (bytesOf: BytesOf): Promise<WebAssembly.Module> =>
  compileFile(bytesOf, LANES_FILE)
