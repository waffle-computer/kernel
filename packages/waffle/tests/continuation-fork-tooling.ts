import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  PROGRAM_MAX_MEMORY_BYTES,
  stripWasmNames,
  wasiTarget,
  wasiSjljCompileFlags,
  wasiSjljLinkFlags,
} from "../../../tools/program-build-tools.ts"
import { InterruptProfile } from "../core/interrupt-profile.ts"
import { ContinuationAbi } from "../interrupt/continuation-abi.ts"
import { buildRawProbes, ordinaryStart } from "./continuation-fork-probes.ts"
import { buildRunnerProbes } from "./continuation-fork-runners.ts"
import { loadWafflify, type WafflifyResult } from "../interrupt/wafflify.ts"
import {
  assetName,
  CONTINUATION_GUEST,
  CONTINUATION_MANIFEST,
  type ContinuationAsset,
} from "./continuation-fork-assets.ts"
import { portableInput, portableNames } from "./continuation-fork-portable.ts"
import { startOwned } from "../scripts/owned-command.ts"
import type { ForkToolRunner } from "./fork-libc-tooling.ts"

const continuationWasm = "continuation-fork.wasm"
const fixedWasm = "continuation-fork-fixed.wasm"
const native = "continuation-fork-native"
export const continuationCachedArtifacts = [continuationWasm, fixedWasm, native]

export async function buildContinuationFixtures(
  ctx: Pick<ForkToolRunner, "run" | "sdk" | "repo" | "root">,
  sysroot: string,
): Promise<void> {
  const source = join(ctx.repo, "tests/fixtures/continuation-fork.c")
  const flags = ["-std=gnu11", "-Wall", "-Wextra", "-Wpedantic", "-Werror", "-O2"]
  await ctx.run(
    [process.env.CC ?? "cc"].concat(flags, [
      source,
      "-pthread",
      "-lrt",
      "-o",
      join(ctx.root, native),
    ]),
  )
  const clang = [join(ctx.sdk, "bin/clang"), `--target=${wasiTarget}`, `--sysroot=${sysroot}`]
  const object = join(ctx.root, "continuation-fork.o")
  await ctx.run(
    clang.concat(flags, "-D_WAFFLE_CONTINUATION_FORK", wasiSjljCompileFlags, [
      "-c",
      source,
      "-o",
      object,
    ]),
  )
  const library = join(sysroot, "lib", wasiTarget)
  const link = clang.concat(
    [
      object,
      join(library, "waffle-command-cwd.o"),
      join(library, "waffle-process.o"),
      join(library, "waffle-locks.o"),
      join(library, "waffle-sockets.o"),
      join(library, "waffle-continuation-fork.o"),
    ],
    wasiSjljLinkFlags,
  )
  await ctx.run(
    link.concat([
      `-Wl,--max-memory=${PROGRAM_MAX_MEMORY_BYTES}`,
      "-o",
      join(ctx.root, continuationWasm),
    ]),
  )
  await ctx.run(
    link.concat([
      "-Wl,--initial-memory=524288",
      "-Wl,--no-growable-memory",
      "-o",
      join(ctx.root, fixedWasm),
    ]),
  )
}

/** Only the linked C inputs are cached. Prepare once per run, even on a fixture cache hit. */
export async function prepareContinuations(fixtures: string, output: string): Promise<void> {
  const transform = await loadWafflify()
  const command = (file: string) => {
    const result = transform(
      stripWasmNames(readFileSync(join(fixtures, file))),
      InterruptProfile.Ordinary,
    )
    assert.equal(result.receipt.fork, ContinuationAbi.fork_profile, file)
    return result
  }
  const runners = await buildRunnerProbes()
  const assets: Record<string, WafflifyResult> = {
    [CONTINUATION_GUEST]: command(continuationWasm),
    "arena-refused": command(fixedWasm),
    ordinaryStart: transform(await ordinaryStart(), InterruptProfile.Ordinary),
    ...runners.prepared,
  }
  const manifest: ContinuationAsset[] = []
  for (const [name, { bytes, receipt }] of Object.entries(assets)) {
    writeFileSync(join(output, assetName(manifest.length)), bytes)
    manifest.push({ name, receipt })
  }
  const probes = await buildRawProbes(assets[CONTINUATION_GUEST]!.bytes)
  for (const [name, bytes] of Object.entries({ ...probes, ...runners.raw })) {
    writeFileSync(join(output, assetName(manifest.length)), bytes)
    manifest.push({ name })
  }
  writeFileSync(join(output, CONTINUATION_MANIFEST), JSON.stringify(manifest))
}

export async function verifyNativeContinuations(
  ctx: Pick<ForkToolRunner, "root" | "fixtures">,
  signal?: AbortSignal,
) {
  for (const name of portableNames) {
    const cwd = mkdtempSync(join(ctx.root, "continuation-native-"))
    const result = await startOwned([join(ctx.fixtures, native), name], {
      signal,
      cwd,
      timeoutMs: 60_000,
      stdin: portableInput(name),
      output: "pipe",
    }).result
    assert.equal(result.stopped, false, name)
    assert.equal(result.exitCode, 0, `${name}: ${result.stdout}${result.stderr}`)
    assert.equal(result.stdout, `${name} ok\n`)
    assert.equal(result.stderr, "", name)
  }
}
