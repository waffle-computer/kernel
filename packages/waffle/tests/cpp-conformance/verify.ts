import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import {
  VerificationMode,
  verifyWasiGuest,
  WASI_THREADS_TARGET,
} from "../../../../tools/program-build-tools.ts"
import {
  programOptimizationFlags,
  programOptimizerPath,
  verifyProgramOptimizer,
} from "../../../../tools/program-optimize.ts"
import type { WasiTarget } from "../../../../tools/wasi-libc-install.ts"
import { InterruptProfile } from "../../core/interrupt-profile.js"
import { rewriteInterrupts } from "../../interrupt/rewriter.ts"
import { loadWafflify } from "../../interrupt/wafflify-prepare.js"
import { THREAD_DEFAULT_MEMORY_PAGES } from "../../memory/shared-memory-limits.js"
import { run } from "../../tooling/libc/packed-toolchain.ts"
import { Program, exceptionFixtures } from "./programs.js"

const wafflify = await loadWafflify()
const optimizer = programOptimizerPath(resolve(import.meta.dir, "../../../.."), process.env)
verifyProgramOptimizer(optimizer)

function verify(path: string, target: WasiTarget, file: string) {
  const threaded = target === WASI_THREADS_TARGET
  verifyWasiGuest(path, {
    target,
    profile: VerificationMode.Shared,
    requiredImports:
      file === Program.Features
        ? ["wasi_snapshot_preview1.clock_time_get", "wasi_snapshot_preview1.random_get"]
        : undefined,
    threadMaximumPages: threaded ? THREAD_DEFAULT_MEMORY_PAGES : undefined,
  })
  const input = new Uint8Array(readFileSync(path))
  const profile = threaded ? InterruptProfile.Supervised : InterruptProfile.Ordinary
  const ts = () => rewriteInterrupts(input, { profile })
  const rust = () => wafflify(input, profile).bytes
  if (file === Program.Legacy) {
    assert.throws(ts, { name: "CompileError", message: /legacy EH/ })
    assert.throws(rust, { name: "CompileError", message: /legacy_exceptions/ })
    return input
  }
  assert(WebAssembly.validate(ts()), path)
  assert(WebAssembly.validate(rust()), path)
  return input
}

export async function verifyFixtures(
  directory: string,
  output: string,
  target: WasiTarget,
  fixtures: Map<string, Uint8Array<ArrayBuffer>>,
) {
  const flags = [optimizer].concat(programOptimizationFlags)
  if (target === WASI_THREADS_TARGET) flags.push("--enable-threads")
  for (const file of exceptionFixtures(target).concat(Program.NoExceptions, Program.Parse)) {
    const raw = join(output, file)
    const optimized = join(directory, `${target}-${file}`)
    verify(raw, target, file)
    await run(flags.concat(raw, "-o", optimized), directory)
    fixtures.set(`${target}/${file}`, verify(optimized, target, file))
  }
}
