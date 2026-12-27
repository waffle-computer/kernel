/** Gets the modules of the core ready for a kernel of a certain size. */
import type { KernelLayout } from "../core-ts/combined/kernel/memory.ts"
import type { CoreModules } from "./core.ts"
import { ALONE, BRIDGE_SECTION } from "../abi/module-shape.ts"
import { type BytesOf, CORE_FILE, LANES_FILE, type ModuleOf } from "./source.ts"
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
export const modulesFrom =
  (bytesOf: BytesOf): ModuleOf =>
  async (file) =>
    WebAssembly.compile(await bytesOf(file))
/** `isAsked` resolves once the page has asked its server for all that the start needs. What this does next would hold that up. */
export async function compileCore(
  moduleOf: ModuleOf,
  isAsked?: Promise<unknown>,
): Promise<Compiled> {
  const kernel = await moduleOf(CORE_FILE)
  await isAsked
  const [bridge, sharedBridge] = await bridgesIn(kernel)
  return { kernel, bridge: bridge!, sharedBridge: sharedBridge! }
}
export async function loadModules(
  moduleOf: ModuleOf,
  at: KernelLayout,
  areas: Areas,
  isAsked?: Promise<unknown>,
): Promise<CoreModules> {
  return { ...(await compileCore(moduleOf, isAsked)), ...newTables(at, areas) }
}
/** The small module for the calls of programs behind lanes. No start loads it: a page needs it with its first such program. */
export const compileForLanes = (moduleOf: ModuleOf): Promise<WebAssembly.Module> =>
  moduleOf(LANES_FILE)
