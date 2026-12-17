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

export const LINUX_PARITY_FIXTURES = [
  "libc-memfd-seals",
  "libc-linux-events",
  "libc-opath-parity",
  "libc-statfs-parity",
  "libc-signals-parity",
  "libc-clock-parity",
] as const
export type LinuxParityFixtureName = (typeof LINUX_PARITY_FIXTURES)[number]

export const LINUX_PARITY_TARGETS: readonly WasiTarget[] = [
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

export function expectedFixtureOutput(fixtureName: LinuxParityFixtureName): string {
  return readFileSync(join(import.meta.dir, `fixtures/${fixtureName}.expected`), "utf8")
}

/** The Rust parity crate, which prints the C fixtures' lines through the `libc` crate. */
export const RUST_PARITY_CRATE = join(import.meta.dir, "fixtures/linux-parity-rust")

/** Each Rust parity mode and the C fixture whose `.expected` it prints. */
export const RUST_PARITY_MODES = {
  opath: "libc-opath-parity",
  statfs: "libc-statfs-parity",
  signals: "libc-signals-parity",
  clock: "libc-clock-parity",
  pty: "libc-pty-parity",
} as const
export type RustParityMode = keyof typeof RUST_PARITY_MODES

// The pty fixture's forked children need the continuation-fork profile, which the shared
// threads target the Rust crate builds for does not have.
const FORK_ONLY_LINE = /^(login_tty|forkpty)[ :]/

/** The lines the Rust crate prints in `mode`: its C fixture's, without the forked children. */
export function rustParityExpected(mode: RustParityMode): string {
  const text = readFileSync(
    join(import.meta.dir, `fixtures/${RUST_PARITY_MODES[mode]}.expected`),
    "utf8",
  )
  return text
    .split("\n")
    .filter((line) => !FORK_ONLY_LINE.test(line))
    .join("\n")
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
  const scratchDir = mkdtempSync(join(scratchRoot, "waffle-linux-parity-build-"))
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

export function compileLinuxParityFixture(
  fixtureName: LinuxParityFixtureName,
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
