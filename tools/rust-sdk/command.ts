import assert from "node:assert/strict"
import { InterruptProfile } from "../../packages/waffle/core/interrupt-profile.ts"
import { inspectDefaultLauncherAbi } from "../../packages/waffle/core/preview1-abi.ts"
import { createRuntime, type Runtime } from "../../packages/waffle/index.ts"
import { loadWafflify } from "../../packages/waffle/interrupt/wafflify-prepare.ts"
import { parseModuleMemory } from "../../packages/waffle/memory/declarations.ts"
import { defineProgramPackage, installPrograms } from "../../packages/waffle/programs/index.ts"

async function commandSource(raw: Uint8Array<ArrayBuffer>) {
  assert.deepEqual(inspectDefaultLauncherAbi(raw, { rewritten: false }), { valid: true })
  const shared = parseModuleMemory(raw).some(({ kind }) => kind === "shared")
  if (!shared) return { source: async () => raw }
  const prepare = await loadWafflify()
  const { bytes, receipt } = prepare(raw, InterruptProfile.Supervised)
  return { source: async () => bytes, prepared: receipt }
}

/**
 * Pass raw Cargo output. All aliases share the command's bytes and, for threads, its Wafflify
 * receipt. Return the guest result from exercise to check it after the runtime has shut down.
 */
export async function withCommand<T>(
  path: string,
  bytes: Uint8Array<ArrayBuffer>,
  exercise: (runtime: Runtime) => Promise<T>,
  aliases: readonly string[] = [],
): Promise<T> {
  const program = { path, aliases, ...(await commandSource(bytes)) }
  const runtime = createRuntime()
  try {
    await runtime.filesystem.mkdirp("/work")
    await installPrograms(runtime, [defineProgramPackage({ name: "rust", programs: [program] })])
    return await exercise(runtime)
  } finally {
    await runtime.dispose()
  }
}
