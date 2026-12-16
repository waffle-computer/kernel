import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  readWasiLibcPin,
  resolveWasiSdk,
  type WasiTarget,
} from "../../../tools/wasi-libc-install.ts"
import { developmentSysroot, pinnedFixtureSysroot } from "../scripts/fixture-sysroot.ts"
import { startOwned } from "../scripts/owned-command.ts"

const PACKAGE_ROOT = resolve(import.meta.dir, "..")
const THREADS_TARGET: WasiTarget = "wasm32-wasip1-threads"

export const LINUX_EVENTS_FIXTURES = ["libc-memfd-seals", "libc-linux-events"] as const
export type LinuxEventsFixtureName = (typeof LINUX_EVENTS_FIXTURES)[number]

export const LINUX_EVENTS_TARGETS: readonly WasiTarget[] = [
  "wasm32-wasip1",
  "wasm32-wasip1-threads",
]

export const NEW_EVENT_RUNTIME_PROC_IMPORTS = [
  "eventfd",
  "timerfd_create",
  "timerfd_settime",
  "timerfd_gettime",
  "signalfd",
  "epoll_create1",
  "epoll_ctl",
  "epoll_pwait",
] as const

export function expectedFixtureOutput(fixtureName: LinuxEventsFixtureName): string {
  return readFileSync(join(import.meta.dir, `fixtures/${fixtureName}.expected`), "utf8")
}

interface CompileOptions {
  readonly sourcePath: string
  readonly target: WasiTarget
  readonly withSockets: boolean
  readonly outputName: string
}

async function compileWaffleC(options: CompileOptions): Promise<Uint8Array<ArrayBuffer>> {
  const { sdk } = resolveWasiSdk(readWasiLibcPin(PACKAGE_ROOT), process.env)
  const sysroot =
    developmentSysroot(options.target) ?? (await pinnedFixtureSysroot(options.target, undefined))
  const scratchRoot = process.env.WASI_LIBC_SCRATCH_ROOT ?? tmpdir()
  const scratchDir = mkdtempSync(join(scratchRoot, "waffle-linux-events-build-"))
  const outPath = join(scratchDir, options.outputName)
  const clang = join(sdk, "bin/clang")
  const libDir = join(sysroot.path, "lib", options.target)
  const objects = [join(libDir, "waffle-process.o")].concat(
    options.withSockets ? [join(libDir, "waffle-sockets.o")] : [],
  )
  const threadFlags =
    options.target === THREADS_TARGET
      ? ["-pthread", "-Wl,--import-memory", "-Wl,--shared-memory"]
      : []
  const args = [
    clang,
    "--no-wasm-opt",
    `--target=${options.target}`,
    `--sysroot=${sysroot.path}`,
    "-O2",
    "-Wall",
    "-Werror",
    "-ffunction-sections",
    "-Wl,--gc-sections",
    "-Wl,--max-memory=268435456",
  ].concat(threadFlags, [options.sourcePath], objects, ["-o", outPath])
  try {
    const result = await startOwned(args, {
      cwd: PACKAGE_ROOT,
      env: process.env,
      timeoutMs: 120_000,
      output: "pipe",
    }).result
    if (result.stopped || result.exitCode !== 0) {
      throw new Error(
        `clang failed for ${options.outputName} (${options.target}):\n${result.stderr}`,
      )
    }
    return Uint8Array.from(readFileSync(outPath))
  } finally {
    rmSync(scratchDir, { recursive: true, force: true })
  }
}

export function compileLinuxEventsFixture(
  fixtureName: LinuxEventsFixtureName,
  target: WasiTarget,
): Promise<Uint8Array<ArrayBuffer>> {
  return compileWaffleC({
    sourcePath: join(import.meta.dir, `fixtures/${fixtureName}.c`),
    target,
    withSockets: true,
    outputName: `${fixtureName}-${target}.wasm`,
  })
}

export async function compileInlineCProbe(
  label: string,
  sourceText: string,
  target: WasiTarget,
): Promise<Uint8Array<ArrayBuffer>> {
  const scratchRoot = process.env.WASI_LIBC_SCRATCH_ROOT ?? tmpdir()
  const sourceDir = mkdtempSync(join(scratchRoot, `waffle-${label}-src-`))
  const sourcePath = join(sourceDir, `${label}.c`)
  try {
    writeFileSync(sourcePath, sourceText)
    return await compileWaffleC({
      sourcePath,
      target,
      withSockets: false,
      outputName: `${label}-${target}.wasm`,
    })
  } finally {
    rmSync(sourceDir, { recursive: true, force: true })
  }
}

export function sortedFunctionImports(bytes: Uint8Array<ArrayBuffer>): string[] {
  const compiled = new WebAssembly.Module(bytes)
  const imports = WebAssembly.Module.imports(compiled)
    .filter((entry) => entry.kind === "function")
    .map((entry) => `${entry.module}.${entry.name}`)
  imports.sort()
  return imports
}
