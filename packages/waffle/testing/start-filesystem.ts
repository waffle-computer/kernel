/** Only the compiled modules are shared. Every filesystem has its own tables and instances. */
import { memoizeLoad } from "../core/control/memoize-load.ts"
import { RuntimeFileError, RuntimeFileFailure } from "../core/control/runtime-file-error.ts"
import { compileCore, modulesFrom } from "../kernel/core/load.ts"
import { CORE, readKernel } from "../kernel/node/places.ts"
import type { Machine } from "../kernel/page/api/page.ts"
import type { CompiledCore, FilesystemLife } from "./memory-machine.ts"

const isOtherBuild = (cause: unknown): boolean =>
  cause instanceof WebAssembly.LinkError || cause instanceof WebAssembly.CompileError

function failureOf(cause: unknown): unknown {
  if (!isOtherBuild(cause)) return cause
  return new RuntimeFileError(new URL(CORE), RuntimeFileFailure.OTHER_VERSION, { cause })
}
const newLoad = (): (() => Promise<CompiledCore>) =>
  memoizeLoad(() => compileCore(modulesFrom(() => readKernel(CORE))))
let compiled = newLoad()

export async function startFilesystem(
  isOnDisk: boolean,
  most: number,
  life: FilesystemLife,
): Promise<Machine> {
  const load = compiled
  try {
    const [modules, { memoryMachine }] = await Promise.all([load(), import("./memory-machine.ts")])
    return await memoryMachine(isOnDisk, most, life, modules)
  } catch (cause) {
    // A module of another build can compile. Only its first instance checks the tables, and the file may be repaired by the next start.
    if (isOtherBuild(cause) && compiled === load) compiled = newLoad()
    throw failureOf(cause)
  }
}
