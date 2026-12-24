import assert from "node:assert/strict"
import { inspectDefaultLauncherAbi } from "../../packages/waffle/core/preview1-abi.ts"
import { createRuntime, type Runtime } from "../../packages/waffle/index.ts"
import { defineProgramPackage, installPrograms } from "../../packages/waffle/programs/index.ts"

/** Installs the command in a runtime of its own, for as long as `exercise` takes. The runtime must have all that it imports. */
export async function withCommand(
  path: string,
  bytes: Uint8Array<ArrayBuffer>,
  exercise: (runtime: Runtime) => Promise<void>,
): Promise<void> {
  assert.deepEqual(inspectDefaultLauncherAbi(bytes, { rewritten: false }), { valid: true })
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
