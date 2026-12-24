import assert from "node:assert/strict"
import { inspectDefaultLauncherAbi } from "../../packages/waffle/core/preview1-abi.ts"
import { createRuntime, type Runtime } from "../../packages/waffle/index.ts"
import { parseModuleMemory } from "../../packages/waffle/memory/declarations.ts"
import { defineProgramPackage, installPrograms } from "../../packages/waffle/programs/index.ts"

/** The kernel can't start a program with threads yet that wasn't prepared when it was built. */
const hasThreads = (bytes: Uint8Array<ArrayBuffer>): boolean =>
  parseModuleMemory(bytes).some(({ kind }) => kind === "shared")

/**
 * Installs the command in a runtime of its own, for as long as `exercise` takes. The runtime must have all that it imports. That is
 * the only check of a command that can't run yet: one with threads, or one that needs `missing`, a call that the kernel lacks.
 */
export async function withCommand(
  path: string,
  bytes: Uint8Array<ArrayBuffer>,
  exercise: (runtime: Runtime) => Promise<void>,
  missing?: "posix_fallocate",
): Promise<void> {
  assert.deepEqual(inspectDefaultLauncherAbi(bytes, { rewritten: false }), { valid: true })
  if (missing || hasThreads(bytes)) return
  const runtime = createRuntime()
  try {
    await runtime.filesystem.mkdirp("/work")
    await installPrograms(runtime, [
      defineProgramPackage({ name: "rust", programs: [{ path, source: async () => bytes }] }),
    ])
    await exercise(runtime)
  } finally {
    await runtime.dispose()
  }
}
