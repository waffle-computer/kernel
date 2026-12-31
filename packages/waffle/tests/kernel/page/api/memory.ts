/**
 * The memory of a runtime in a test. With `LAB_CORE=rust` the page asks the core in Rust, as far as it can. So do the programs of
 * `../beside.ts`.
 */
import { newTables } from "../../../../kernel/core/tables.ts"
import { AREAS, Core, coreNamed, modulesFor } from "../../core/builds.ts"
import { CheckedCore, TimedCore } from "../../core/checked.ts"
import { coreFile } from "../../core/files.ts"
import { memories } from "../../core/version.ts"
import type { TableOwner } from "../../../../kernel/core/host/table-owner.ts"
import { type CoreModules, newMemory, PageInRust, wordsOf } from "../../core.ts"
import { type KernelLayout, kernelLayout } from "../../../../kernel/tables/memory.ts"

const selected = coreNamed(process.env.LAB_CORE)
const compiled = await modulesFor(selected, coreFile, kernelLayout({}))

export interface TestMemory {
  readonly memory: SharedArrayBuffer
  /** Undefined for TypeScript. */
  readonly core: CoreModules | undefined
}
export function memoryFor(at: KernelLayout): TestMemory {
  if (!compiled) return { memory: newMemory(at), core: undefined }
  const core = { ...compiled, ...newTables(at, AREAS) }
  const memory = wordsOf(core)
  // Whoever plays a program on it needs the same tables.
  memories.set(memory, core)
  return { memory, core }
}
const fail = (error: unknown): never => {
  throw error
}
/**
 * As `System` makes it for the page's `kernel`. Here a core that doesn't start is an error of the test. `step` comes before every store
 * and atomic access of a build that stops there.
 */
export function pageCore(
  kernel: TableOwner,
  modules: CoreModules | undefined,
  step?: () => void,
): PageInRust | undefined {
  if (!modules) return undefined
  // The builds that stop at stores also import the simulator's pause and copy operations.
  const checked = selected === Core.CHECKED || selected === Core.LOADS
  const make = () =>
    checked ? new CheckedCore(modules, kernel, step) : new TimedCore(modules, kernel)
  const core = new PageInRust(kernel, modules, fail, make)
  kernel.pageCore = core
  return core
}
