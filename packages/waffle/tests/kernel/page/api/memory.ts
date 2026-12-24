/**
 * The memory of a runtime in a test. With `LAB_CORE=rust` the page asks the core in Rust, as far as it can. The programs of
 * these tests ask TypeScript either way.
 */
import { newTables } from "../../../../kernel/core/tables.ts"
import { coreNamed, modulesFor } from "../../core/builds.ts"
import { coreFile } from "../../core/files.ts"
import {
  type CoreModules,
  type KernelLayout,
  kernelLayout,
  newMemory,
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
  const core = { ...compiled, tables: newTables(at) }
  return { memory: wordsOf(core), core }
}
