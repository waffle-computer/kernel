/**
 * The memory of a runtime in a test. With `LAB_CORE=rust` the page asks the core in Rust, as far as it can. So do the programs of
 * `../beside.ts`.
 */
import { newTables } from "../../../../kernel/core/tables.ts"
import { AREAS, coreNamed, modulesFor } from "../../core/builds.ts"
import { coreFile } from "../../core/files.ts"
import { memories } from "../../core/version.ts"
import {
  type CoreModules,
  type Kernel,
  type KernelLayout,
  kernelLayout,
  newMemory,
  PageInRust,
  wordsOf,
} from "../../core.ts"

const compiled = await modulesFor(coreNamed(process.env.LAB_CORE), coreFile, kernelLayout({}))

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
/** As `System` makes it for the page's `kernel`. Here a core that doesn't start is an error of the test. */
export function pageCore(kernel: Kernel, modules: CoreModules | undefined): PageInRust | undefined {
  if (!modules) return undefined
  const core = new PageInRust(kernel, modules, fail)
  kernel.pageCore = core
  return core
}
