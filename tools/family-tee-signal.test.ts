// Coreutils tee signal-sentinel check linked against the local coreutils tee crate.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { test } from "node:test"
import { createRuntime } from "@waffle-os/runtime"
import { defineProgramPackage, installPrograms } from "@waffle-os/runtime/programs"
import {
  stageProgram,
  wasiBuildConfiguration,
  wasiSysrootCommand,
} from "./program-build-tools.ts"
import type { WafflifyProcessOperation } from "./program-preparation.ts"
import { wafflifyExecutable, wafflifyPreparation } from "./program-wafflify.ts"

const repository = resolve(import.meta.dirname, "..")

wafflifyExecutable()

function scratch<T>(run: (directory: string) => T): T {
  const parent = resolve(repository, ".build")
  mkdirSync(parent, { recursive: true })
  const directory = mkdtempSync(resolve(parent, "family-tee-signal-"))
  try {
    return run(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

function signalFixture(directory: string) {
  const recipe = { root: repository, waffle: resolve(repository, "packages/waffle") }
  const [command, args] = wasiSysrootCommand(recipe)
  execFileSync(command, args)
  const { linker, sysroot, target } = wasiBuildConfiguration(recipe)
  const object = resolve(directory, "tee-signal.o")
  const linked = resolve(directory, "tee-signal.wasm")
  const fixture = resolve(import.meta.dirname, "fixtures/tee-signal")
  execFileSync("rustc", [
    "--edition=2024",
    "--crate-type=lib",
    "--emit=obj",
    "--target",
    target,
    "-O",
    `${fixture}.rs`,
    "-o",
    object,
  ])
  execFileSync(linker, [
    `--target=${target}`,
    `--sysroot=${sysroot}`,
    "-O2",
    "-Wl,--max-memory=268435456",
    `${fixture}.c`,
    object,
    "-o",
    linked,
  ])
  const source = resolve(directory, "input.wasm")
  const output = resolve(directory, "dist/program.wasm")
  mkdirSync(resolve(directory, "dist"), { recursive: true })
  writeFileSync(source, readFileSync(linked))
  const receipt = stageProgram(source, output, {}, undefined, {
    prepare: wafflifyPreparation,
    emitSymbols: false,
  })
  const [optimized, strip, step] = receipt.operations
  assert.ok(optimized && strip && step && receipt.operations.length === 3)
  return { bytes: readFileSync(output), step: step as WafflifyProcessOperation }
}

test(
  "tee signal sentinels match signal.h and preserve a handler at slot 1",
  { timeout: 300_000 },
  async () => {
    const { bytes, step } = scratch(signalFixture)
    const program = { path: "/bin/signals", source: async () => bytes, prepared: step.receipt }
    const runtime = createRuntime()
    try {
      await installPrograms(runtime, [
        defineProgramPackage({ name: "signals", programs: [program] }),
      ])
      const result = await runtime.spawn(program.path, []).result
      assert.equal(result.exit?.status, 0, new TextDecoder().decode(result.stderr.bytes))
    } finally {
      await runtime.dispose()
    }
  },
)
