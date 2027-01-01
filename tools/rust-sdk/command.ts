import assert from "node:assert/strict"
import { ContinuationAbi } from "../../packages/waffle/interrupt/continuation-abi.ts"
import { InterruptProfile } from "../../packages/waffle/core/interrupt-profile.ts"
import { inspectDefaultLauncherAbi } from "../../packages/waffle/core/preview1-abi.ts"
import { createRuntime, type Runtime, type RuntimeOptions } from "../../packages/waffle/index.ts"
import { loadWafflify } from "../../packages/waffle/interrupt/wafflify-prepare.ts"
import { parseModuleMemory } from "../../packages/waffle/memory/declarations.ts"
import { defineProgramPackage, installPrograms } from "../../packages/waffle/programs/index.ts"

/** Only preparation can supply this import, so the launcher refuses the raw bytes. */
function suspends(raw: Uint8Array<ArrayBuffer>) {
  const { intrinsic_module, suspend } = ContinuationAbi.imports
  return WebAssembly.Module.imports(new WebAssembly.Module(raw)).some(
    ({ module, name }) => module === intrinsic_module && name === suspend,
  )
}

async function commandSource(raw: Uint8Array<ArrayBuffer>) {
  const forks = suspends(raw)
  if (!forks)
    assert.deepEqual(inspectDefaultLauncherAbi(raw, { rewritten: false }), { valid: true })
  const shared = parseModuleMemory(raw).some(({ kind }) => kind === "shared")
  if (!shared && !forks) return { source: async () => raw }
  const prepare = await loadWafflify()
  const profile = shared ? InterruptProfile.Supervised : InterruptProfile.Ordinary
  const { bytes, receipt } = prepare(raw, profile)
  // Wafflify replaces only its own import. Any other unknown one is still in its output.
  if (forks)
    assert.deepEqual(inspectDefaultLauncherAbi(bytes, { rewritten: true }), { valid: true })
  return { source: async () => bytes, prepared: receipt }
}

/**
 * Pass raw Cargo output. All aliases share the command's bytes and, for threads and fork, its
 * Wafflify receipt. Return the guest result from exercise to check it after the runtime has shut down.
 */
export async function withCommand<T>(
  path: string,
  bytes: Uint8Array<ArrayBuffer>,
  exercise: (runtime: Runtime) => Promise<T>,
  aliases: readonly string[] = [],
  options: RuntimeOptions = {},
): Promise<T> {
  const program = { path, aliases, ...(await commandSource(bytes)) }
  const runtime = createRuntime(options)
  try {
    await runtime.filesystem.mkdirp("/work")
    await installPrograms(runtime, [defineProgramPackage({ name: "rust", programs: [program] })])
    return await exercise(runtime)
  } finally {
    await runtime.dispose()
  }
}
