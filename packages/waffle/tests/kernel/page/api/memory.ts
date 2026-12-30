/**
 * The memory of a runtime in a test, and the build of the core that `LAB_CORE` names for its page. The programs of `../beside.ts`
 * use the same one.
 */
import { newTables } from "../../../../kernel/core/tables.ts"
import { AREAS, Core, coreNamed, modulesFor } from "../../core/builds.ts"
import { CheckedCore } from "../../core/checked.ts"
import { coreFile } from "../../core/files.ts"
import { memories } from "../../core/version.ts"
import type { TableOwner } from "../../../../kernel/core/host/table-owner.ts"
import { type CoreModules, PageInRust, wordsOf } from "../../core.ts"
import { type KernelLayout, kernelLayout } from "../../../../kernel/tables/memory.ts"

const selected = coreNamed(process.env.LAB_CORE)
const compiled = await modulesFor(selected, coreFile, kernelLayout({}))

export interface TestMemory {
  readonly memory: SharedArrayBuffer
  readonly core: CoreModules
}
export function memoryFor(at: KernelLayout): TestMemory {
  if (!compiled) throw new Error("missing test core")
  const core = { ...compiled, ...newTables(at, AREAS) }
  const memory = wordsOf(core)
  // Whoever plays a program on it needs the same tables.
  memories.set(memory, core)
  return { memory, core }
}
const fail = (error: unknown): never => {
  throw error
}
/** As `System` makes it for the page's `kernel`. Here a core that doesn't start is an error of the test. */
export function pageCore(kernel: TableOwner, modules: CoreModules): PageInRust {
  // The builds that stop at stores also import the simulator's pause and copy operations.
  const checked = selected === Core.CHECKED || selected === Core.LOADS
  const make = checked ? () => new CheckedCore(modules, kernel) : undefined
  const core = new PageInRust(kernel, modules, fail, make)
  kernel.pageCore = core
  return core
}
