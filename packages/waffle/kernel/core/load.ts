/** Gets the modules of the core ready for a kernel of a certain size. */
import type { KernelLayout } from "../tables/memory.ts"
import type { CoreModules } from "./core.ts"
import { ALONE, BRIDGE_SECTION } from "../abi/module-shape.ts"
import { type BytesOf, CORE_FILE, LANES_FILE, type ModuleOf } from "./source.ts"
import { type Areas, newTables, tableBytes, type Tables } from "./tables.ts"

type Compiled = Omit<CoreModules, keyof Tables>

const PLACE_BYTES = 2
/**
 * The two kinds of the small module beside programs. A module has to say whether threads share the memory that it imports, and
 * nothing else in it depends on that. So the file has the one for threads, and the other one is made of it here.
 */
function bridgesIn(kernel: WebAssembly.Module): Promise<WebAssembly.Module[]> {
  const [section] = WebAssembly.Module.customSections(kernel, BRIDGE_SECTION)
  if (!section)
    throw new WebAssembly.LinkError(`the kernel's module has no ${BRIDGE_SECTION} in it`)
  if (section.byteLength < PLACE_BYTES) throw new WebAssembly.LinkError("missing bridge offset")
  const place = new DataView(section).getUint16(0, true)
  const shared = new Uint8Array(section, PLACE_BYTES)
  if (place + ALONE.length > shared.length) throw new WebAssembly.LinkError("invalid bridge offset")
  const alone = shared.slice()
  alone.set(ALONE, place)
  return Promise.all([alone, shared].map((bytes) => WebAssembly.compile(bytes)))
}
export const modulesFrom =
  (bytesOf: BytesOf): ModuleOf =>
  async (file) =>
    WebAssembly.compile(await bytesOf(file))
/** What the start of a page says about the making of its core. */
export interface Gates {
  /** Resolves once the page has asked its server for all that the start needs. What comes after the module would hold that up. */
  readonly asked?: Promise<unknown>
  /** Counts the tables before they are made. Throws when the page may not have so much, or when nobody wants them any more. */
  readonly admit?: (bytes: number) => void
}
export async function compileCore(moduleOf: ModuleOf, asked?: Promise<unknown>): Promise<Compiled> {
  const kernel = await moduleOf(CORE_FILE)
  await asked
  const [bridge, sharedBridge] = await bridgesIn(kernel)
  return { kernel, bridge: bridge!, sharedBridge: sharedBridge! }
}
export async function loadModules(
  moduleOf: ModuleOf,
  at: KernelLayout,
  areas: Areas,
  { asked, admit }: Gates = {},
): Promise<CoreModules> {
  const compiled = await compileCore(moduleOf, asked)
  admit?.(tableBytes(at, areas))
  return { ...compiled, ...newTables(at, areas) }
}
/** The small module for the calls of programs behind lanes. No start loads it: a page needs it with its first such program. */
export const compileForLanes = (moduleOf: ModuleOf): Promise<WebAssembly.Module> =>
  moduleOf(LANES_FILE)
