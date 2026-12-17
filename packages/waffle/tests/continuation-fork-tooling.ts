import { THREADED_GUEST, threadedPortable } from "./continuation-threaded.js"
import {
  optimizeProgram,
  programCOptimizationFlags,
  programOptimizerPath,
} from "../../../tools/program-optimize.ts"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  PROGRAM_MAX_MEMORY_BYTES,
  WASI_THREADS_TARGET,
  stripWasmNames,
  wasiTarget,
  type WasiTarget,
  ForkProfileMode,
  wasiBuildConfiguration,
} from "../../../tools/program-build-tools.ts"
import { InterruptProfile } from "../core/interrupt-profile.ts"
import { ContinuationAbi } from "../interrupt/continuation-abi.ts"
import { THREAD_DEFAULT_MEMORY_PAGES } from "../memory/shared-memory-limits.ts"
import { PAGE_BYTES } from "../memory/wasm-pages.ts"
import { PTY_GUEST } from "./continuation-pty.js"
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
const threadedWasm = THREADED_GUEST + ".wasm"
const threadedNative = THREADED_GUEST + "-native"
const ptyWasm = PTY_GUEST + ".wasm"
const ptyNative = PTY_GUEST + "-native"
export const continuationCachedArtifacts = [
  continuationWasm,
  fixedWasm,
  native,
  threadedWasm,
  threadedNative,
  ptyWasm,
  ptyNative,
]

export async function buildContinuationFixtures(
  ctx: Pick<ForkToolRunner, "run" | "sdk" | "repo" | "root">,
  sysroot: string,
  threadsSysroot: string,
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
  await buildThreaded(ctx, threadsSysroot, flags)
  const config = continuationBuild(ctx.repo, sysroot, wasiTarget)
  const clang = [config.linker, `--target=${config.target}`, `--sysroot=${sysroot}`]
  const object = join(ctx.root, "continuation-fork.o")
  await ctx.run(clang.concat(flags, config.cFlags, ["-c", source, "-o", object]))
  const link = clang.concat(object, config.cLinkFlags)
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
  const pty = join(ctx.repo, `tests/fixtures/${PTY_GUEST}.c`)
  await ctx.run(
    [process.env.CC ?? "cc"].concat(flags, [pty, "-lutil", "-o", join(ctx.root, ptyNative)]),
  )
  await ctx.run(
    clang.concat(flags, config.cFlags, pty, config.cLinkFlags, [
      `-Wl,--max-memory=${PROGRAM_MAX_MEMORY_BYTES}`,
      "-o",
      join(ctx.root, ptyWasm),
    ]),
  )
}

const ptyTranscript = () =>
  readFileSync(join(import.meta.dirname, `fixtures/${PTY_GUEST}.expected`), "utf8")

function continuationBuild(waffle: string, sysroot: string, target: WasiTarget) {
  return wasiBuildConfiguration(
    { root: join(waffle, "../.."), waffle, sysroot, target },
    { forkProfile: ForkProfileMode.Continuation, sockets: true, locks: true },
  )
}

async function buildThreaded(
  ctx: Pick<ForkToolRunner, "run" | "sdk" | "repo" | "root">,
  sysroot: string,
  flags: string[],
) {
  const source = join(ctx.repo, "tests/fixtures/continuation-threaded.c")
  await ctx.run(
    [process.env.CC ?? "cc"].concat(flags, [
      source,
      "-pthread",
      "-o",
      join(ctx.root, threadedNative),
    ]),
  )
  const config = continuationBuild(ctx.repo, sysroot, WASI_THREADS_TARGET)
  const linked = join(ctx.root, "threaded-linked.wasm")
  await ctx.run(
    [config.linker, `--target=${config.target}`, `--sysroot=${sysroot}`].concat(
      flags,
      programCOptimizationFlags,
      config.cFlags,
      source,
      config.cLinkFlags,
      "-Wl,--import-memory,--shared-memory",
      "-Wl,--max-memory=" + THREAD_DEFAULT_MEMORY_PAGES * PAGE_BYTES,
      "-o",
      linked,
    ),
  )
  const executable = programOptimizerPath(join(ctx.repo, "../.."), process.env, {
    searchPath: true,
  })
  optimizeProgram(
    {
      source: linked,
      destination: join(ctx.root, threadedWasm),
      verify: (path) => assert.ok(WebAssembly.validate(readFileSync(path))),
    },
    { executable },
  )
}

/** Only the linked C inputs are cached. Prepare once per run, even on a fixture cache hit. */
export async function prepareContinuations(fixtures: string, output: string): Promise<void> {
  const transform = await loadWafflify()
  const command = (
    file: string,
    profile: (typeof InterruptProfile)[keyof typeof InterruptProfile] = InterruptProfile.Ordinary,
  ) => {
    const result = transform(stripWasmNames(readFileSync(join(fixtures, file))), profile)
    assert.equal(result.receipt.fork, ContinuationAbi.fork_profile, file)
    return result
  }
  const runners = await buildRunnerProbes()
  const assets: Record<string, WafflifyResult> = {
    [CONTINUATION_GUEST]: command(continuationWasm),
    [THREADED_GUEST]: command(threadedWasm, InterruptProfile.Supervised),
    [PTY_GUEST]: command(ptyWasm),
    "arena-refused": command(fixedWasm),
    ordinaryStart: transform(await ordinaryStart(), InterruptProfile.Ordinary),
    ...runners.prepared,
  }
  const manifest: ContinuationAsset[] = []
  for (const [name, { bytes, receipt }] of Object.entries(assets)) {
    writeFileSync(join(output, assetName(manifest.length)), bytes)
    const transcript = name === PTY_GUEST ? ptyTranscript() : undefined
    manifest.push({ name, receipt, transcript })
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
  for (const name of Array.from<string>(portableNames).concat(threadedPortable)) {
    const command = threadedPortable.includes(name) ? threadedNative : native
    const cwd = mkdtempSync(join(ctx.root, "continuation-native-"))
    const result = await startOwned([join(ctx.fixtures, command), name], {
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
  await verifyNativePty(ctx, signal)
}

async function verifyNativePty(ctx: Pick<ForkToolRunner, "fixtures">, signal?: AbortSignal) {
  const result = await startOwned([join(ctx.fixtures, ptyNative)], {
    signal,
    timeoutMs: 60_000,
    output: "pipe",
  }).result
  assert.equal(result.stopped, false, PTY_GUEST)
  assert.equal(result.exitCode, 0, `${PTY_GUEST}: ${result.stdout}${result.stderr}`)
  assert.equal(result.stdout, ptyTranscript(), PTY_GUEST)
}
