import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, resolve } from "node:path"
import { wasiBuildConfiguration, wasiTarget, type WasiBuildRecipe } from "./program-build-tools.ts"
import { wasiSysrootOutputs } from "./wasi-libc-install.ts"

/**
 * The flags every C and Rust WASI producer must pass, written out independently of the shared recipe
 * so that dropping one from the recipe fails its tests: setjmp/longjmp as exnref, and no locals below
 * the stack pointer.
 */
export const expectedCompileFlags: readonly string[] = [
  "-mllvm",
  "-wasm-enable-sjlj",
  "-mllvm",
  "-wasm-use-legacy-eh=false",
  "-Xclang",
  "-disable-red-zone",
]

export const expectedSjljLinkFlags = [
  "-Wl,-mllvm,-wasm-enable-sjlj",
  "-Wl,-mllvm,-wasm-use-legacy-eh=false",
  "-lsetjmp",
] as const

/** Clang alone owns the driver option. Cargo shares only the SjLj options. */
export const expectedCLinkFlags = Array.from<string>(expectedSjljLinkFlags).concat("--no-wasm-opt")

const workspaceRoot = resolve(import.meta.dirname, "..")

export function writeFixtureSdk(sdk: string) {
  mkdirSync(resolve(sdk, "bin"), { recursive: true })
  writeFileSync(resolve(sdk, "VERSION"), "35.0+m\nwasi-libc: 1b72a152edb3\nllvm: 5b10d2d74929\n")
  writeFileSync(resolve(sdk, "bin/clang"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
}

export interface ReceiptedWasiRecipeOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly extraLibraries?: readonly string[]
}

/**
 * Temporary wasi-sdk 35.0 + pre-receipted patched sysroot so producer route tests exercise
 * the real `wasiBuildConfiguration` and `wasiBuildEnvironment` without building wasi-libc.
 */
export function createReceiptedWasiRecipe(options: ReceiptedWasiRecipeOptions = {}) {
  const configured = process.env.RUNNER_TEMP ?? tmpdir()
  const scratchParent = existsSync(configured) ? configured : tmpdir()
  mkdirSync(scratchParent, { recursive: true })
  const root = mkdtempSync(resolve(scratchParent, "waffle-wasi-recipe-"))
  const sdk = resolve(root, "sdk")
  writeFixtureSdk(sdk)
  const recipe: WasiBuildRecipe = {
    root,
    waffle: resolve(workspaceRoot, "packages/waffle"),
    env: { ...process.env, WAFFLE_DEV_SYSROOT: undefined, ...options.env, WASI_SDK_PATH: sdk },
  }
  const config = wasiBuildConfiguration(recipe, { profile: true })
  for (const rel of wasiSysrootOutputs(wasiTarget)) {
    const target = resolve(config.sysroot, rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, `fixture ${rel}`)
  }
  const outputsManifest = resolve(config.sysroot, "share", wasiTarget, "sysroot-outputs.txt")
  mkdirSync(dirname(outputsManifest), { recursive: true })
  writeFileSync(outputsManifest, `${wasiSysrootOutputs(wasiTarget).join("\n")}\n`)
  const libDir = resolve(config.sysroot, "lib", wasiTarget)
  mkdirSync(libDir, { recursive: true })
  for (const name of options.extraLibraries ?? []) {
    writeFileSync(resolve(libDir, name), `fixture ${name}`)
  }
  writeFileSync(resolve(config.directory, "recipe.sha256"), config.identity)
  return {
    root,
    sdk,
    recipe,
    config,
    cleanup() {
      rmSync(root, { recursive: true, force: true })
    },
  }
}
