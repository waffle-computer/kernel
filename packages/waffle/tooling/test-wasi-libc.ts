import { developmentSysroot, pinnedFixtureSysroot } from "../scripts/fixture-sysroot.ts"
import { buildContinuationFixtures } from "../tests/continuation-fork-tooling.ts"
import { prepareContinuationGate } from "./libc/continuation.ts"
import { buildThreadFixtures, runThreadFixtures } from "./libc/threads.ts"
import type { CapturedResult } from "./libc/captured-command.ts"
import {
  cachedFixtureFiles,
  linkedInventoryFixtures,
  nativeComparedFixtures,
  nativeOnlyFixtures,
  nativeOracles,
  rustSysrootBundle,
  s1bSignalFixture,
  s2aSignalFixture,
  s2bSignalFixture,
  s3TimersFixture,
  sigtimedwaitFixture,
  sjljFixture,
  sjljLegacyArtifact,
} from "./libc/fixtures.ts"
import { tmpdir } from "node:os"
import { WasmImportModule } from "../memory/wasm-format.ts"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { copyFile, mkdir, rename, rm } from "node:fs/promises"
import { join, dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  hasSysrootOutputs,
  rustProcessLink,
  stageProgram,
  verifyWasiGuest,
  waffleLibcProfileImports,
  wasiBuildConfiguration,
  wasiSjljCompileFlags,
  wasiSjljLinkFlags,
  wasiSysrootCommand,
} from "../../../tools/program-build-tools.ts"
import { readWasiLibcPin, resolveWasiSdk } from "../../../tools/wasi-libc-install.ts"
import {
  optimizeProgram,
  programOptimizerPath,
  verifyProgramOptimizer,
} from "../../../tools/program-optimize.ts"
import { anonymousPipeOutput, HostCwd, NODE_HOST_LIBC_OPTION } from "../tests/node-host/cases.ts"
import {
  libcFixtureRoute,
  verifyLibcFixtureImports,
  verifyLinkedInventoryArtifacts,
} from "../../../tools/linked-artifacts.ts"
import { rewriteInterrupts } from "../interrupt/rewriter.ts"
import { createRuntime } from "../runtime.ts"
import { KERNEL_FIFO_HOLDER_PID } from "../proc/identity.ts"
import { TestVfs as MemFS } from "../tests/vfs-test-fs.ts"
import { addStartSection } from "../tests/fixtures/wasm-start-section.ts"
import { GuestIO, guestFixture } from "./vfs-guest.ts"
import { verifySpawnStartupObservation } from "../tests/spawn-libc-startup.ts"
import { signalCases } from "../tests/signal-libc-runtime.ts"
import {
  CommandCleanupError,
  confirmsRetirement,
  runOwned,
  startOwned,
} from "../scripts/owned-command.ts"
import { parallelChildEnv, testProcessEnv } from "../scripts/test-unit.ts"
import { buildSignalFixtures } from "../tests/signal-libc-tooling.ts"
import { buildSocketFixtures } from "./libc/socket-fixtures.ts"
import { inPublicLoopback, publicLoopbackEnv } from "../tests/public-loopback.ts"
import {
  buildRustSysrootFixtures,
  RUST_CWD_COMMAND_WASM,
  verifiedRustSysrootFixtures,
  rustSysrootOptions,
} from "../scripts/build-rust-sysroot-fixtures.ts"
import {
  buildForkFixtures,
  forkProcFixtures,
  optimizeForkArtifact,
  verifyForkArtifactSet,
  forkArtifactBatches,
  type ForkArtifactBatch,
  type ForkToolRunner,
} from "../tests/fork-libc-tooling.ts"

const selfPath = fileURLToPath(import.meta.url)
const repo = dirname(dirname(selfPath))
const monorepoRoot = resolve(repo, "../..")
// Imports of the phase helpers and --tool-op children do not need the full toolchain.
let sdk: string
let wasmOptExecutable: string
let wasmtimeExecutable: string
const wasmtimeVersion = "49.0.3"
const wasmtimeHint = `Set WASMTIME to Wasmtime ${wasmtimeVersion} or put it on PATH.`
// Clang would otherwise run an incidental wasm-opt before the scanner and explicit pass.
const rawLink = "--no-wasm-opt"
const scratch = process.env.WASI_LIBC_SCRATCH_ROOT ?? tmpdir()
let root = ""
let temporary = ""
let fixtures = ""
const controller = new AbortController()
let safeToRemove = confirmsRetirement()

interface BoundedState {
  readonly tasks: readonly (() => Promise<void>)[]
  readonly signal: AbortSignal
  readonly onFailure?: (error: unknown) => void
  next: number
  failed: boolean
  triggerError?: unknown
}

async function runBoundedWorker(state: BoundedState): Promise<void> {
  while (!state.failed && !state.signal.aborted && state.next < state.tasks.length) {
    const task = state.tasks[state.next++]!
    try {
      await task()
    } catch (error) {
      if (!state.failed) {
        state.failed = true
        state.triggerError = error
      }
      state.onFailure?.(error)
      throw error
    }
  }
}

export async function runBounded(
  tasks: readonly (() => Promise<void>)[],
  concurrency: number,
  signal: AbortSignal = controller.signal,
  onFailure: (error: unknown) => void = () => controller.abort(),
): Promise<void> {
  signal.throwIfAborted()
  if (tasks.length === 0) return
  const limit = Math.max(1, Math.min(concurrency, tasks.length))
  const state: BoundedState = { tasks, signal, onFailure, next: 0, failed: false }
  const settled = await Promise.allSettled(
    Array.from({ length: limit }, () => runBoundedWorker(state)),
  )
  let cleanupError: CommandCleanupError | undefined
  let firstError: unknown
  let hasError = false
  for (const item of settled) {
    if (item.status === "fulfilled") continue
    if (item.reason instanceof CommandCleanupError) cleanupError ??= item.reason
    if (!hasError) {
      hasError = true
      firstError = item.reason
    }
  }
  if (cleanupError) throw cleanupError
  if (hasError) throw state.failed ? state.triggerError : firstError
  signal.throwIfAborted()
}

export async function runLibcPhases(options: {
  readonly signal: AbortSignal
  readonly setup: () => Promise<void>
  readonly verify: () => Promise<void>
  readonly publishCache: () => Promise<void>
}): Promise<void> {
  options.signal.throwIfAborted()
  await options.setup()
  options.signal.throwIfAborted()
  await options.verify()
  options.signal.throwIfAborted()
  await options.publishCache()
  options.signal.throwIfAborted()
}

export async function publishFixtureCacheStaged(options: {
  readonly sourceDir: string
  readonly cacheDir: string
  readonly files: readonly string[]
  readonly signal: AbortSignal
  readonly copyEntry?: (src: string, dst: string) => Promise<void>
}): Promise<void> {
  options.signal.throwIfAborted()
  const staging = `${options.cacheDir}.staging.${process.pid}`
  const copyFn = options.copyEntry ?? copyFile
  await rm(staging, { recursive: true, force: true })
  await mkdir(staging, { recursive: true })
  try {
    for (const name of options.files) {
      options.signal.throwIfAborted()
      await mkdir(dirname(join(staging, name)), { recursive: true })
      await copyFn(join(options.sourceDir, name), join(staging, name))
    }
    // Yield once so a queued SIGTERM/SIGINT delivered during the last copy is observed before rename.
    await new Promise<void>((resolveTick) => setImmediate(resolveTick))
    options.signal.throwIfAborted()
    await rename(staging, options.cacheDir)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

const VERIFY_FORK_ARTIFACTS = "verify-fork-artifacts"
// Tool subprocesses share CI CPUs with the browser suites. Only cap hangs.
const TOOL_OP_HANG_CAP_MS = 600_000

type ToolOp =
  | {
      readonly kind: "optimize-command-cwd"
      readonly source: string
      readonly destination: string
      readonly sdk: string
      readonly executable: string
    }
  | {
      readonly kind: "verify-posix-modes"
      readonly root: string
      readonly sdk: string
    }
  | {
      readonly kind: "stage-command-cwd"
      readonly plain: string
      readonly staged: string
      readonly sdk: string
      readonly executable: string
    }
  | {
      readonly kind: "verify-inventory"
      readonly artifacts: readonly { readonly routeId: string; readonly wasmPath: string }[]
      readonly sdk: string
    }
  | {
      readonly kind: "optimize-fork"
      readonly source: string
      readonly destination: string
      readonly sdk: string
      readonly executable: string
    }
  | {
      readonly kind: typeof VERIFY_FORK_ARTIFACTS
      readonly batch: ForkArtifactBatch
      readonly root: string
      readonly sdk: string
    }

function runToolOp(op: ToolOp): void {
  if (op.kind === "optimize-command-cwd") {
    optimizeProgram(
      {
        source: op.source,
        destination: op.destination,
        verify: (path) => verifyWasiGuest(path, { sdk: op.sdk, profile: "shared" }),
      },
      { executable: op.executable },
    )
    return
  }
  if (op.kind === "verify-posix-modes") {
    // The process fixture covers system information; the modes fixture covers the rest.
    const systemImports = new Set(["nprocessors", "uname_release"])
    const profileImports = Array.from(waffleLibcProfileImports)
    const posixModesImports = profileImports
      .filter((name) => !systemImports.has(name))
      .map((name) => `runtime_fs.${name}`)
    verifyWasiGuest(join(op.root, "libc-process.wasm"), {
      sdk: op.sdk,
      profile: "shared",
      requiredImports: Array.from(systemImports, (name) => `runtime_fs.${name}`),
    })
    const posixModesContract = {
      sdk: op.sdk,
      profile: "shared",
      requiredImports: posixModesImports,
    } as const
    verifyWasiGuest(join(op.root, "posix-modes.wasm"), posixModesContract)
    verifyWasiGuest(join(op.root, "posix-modes-plain.wasm"), { sdk: op.sdk, profile: "none" })
    assert.throws(
      () => verifyWasiGuest(join(op.root, "posix-modes.wasm"), { sdk: op.sdk, profile: "none" }),
      /must not import runtime_(proc|fs)\./,
    )
    const renamed = join(op.root, "posix-modes-renamed-import.wasm")
    writeFileSync(
      renamed,
      renameImport(
        readFileSync(join(op.root, "posix-modes.wasm")),
        WasmImportModule.RuntimeFs,
        "umask",
        "umasq",
      ),
    )
    try {
      assert.throws(
        () => verifyWasiGuest(renamed, posixModesContract),
        /missing required import runtime_fs\.umask/,
      )
    } finally {
      rmSync(renamed, { force: true })
    }
    return
  }
  if (op.kind === "stage-command-cwd") {
    const verification = { sdk: op.sdk, profile: "shared" } as const
    const options = { optimizerExecutable: op.executable }
    stageProgram(op.plain, op.staged, verification, undefined, options)
    return
  }
  if (op.kind === "optimize-fork") {
    optimizeForkArtifact(op.source, op.destination, op.sdk, op.executable)
    return
  }
  if (op.kind === VERIFY_FORK_ARTIFACTS) {
    verifyForkArtifactSet(op.root, op.sdk, op.batch)
    return
  }
  verifyLinkedInventoryArtifacts(op.artifacts, { sdk: op.sdk })
}

async function runOwnedToolOp(op: ToolOp): Promise<void> {
  const result = await capture(
    [process.execPath, selfPath, "--tool-op", JSON.stringify(op)],
    repo,
    TOOL_OP_HANG_CAP_MS,
  )
  assertCompleted(result)
}

/** Every `bun test` of this suite starts here, so each gets the environment of a unit test run. */
async function run(command: string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const bunTestArgs = command[0] === "bun" && command[1] === "test" ? command.slice(1) : undefined
  const childEnv = bunTestArgs ? parallelChildEnv(bunTestArgs, env) : env
  try {
    await runOwned(command, {
      cwd: repo,
      signal: controller.signal,
      env: { ...testProcessEnv(childEnv), TMPDIR: temporary, TMP: temporary, TEMP: temporary },
    })
  } catch (error) {
    if (error instanceof CommandCleanupError) safeToRemove = false
    // The suite runs many commands with one executable, at the same time.
    console.error(`Failed command: ${command.join(" ")}`)
    throw error
  }
}
/** Captured output under the same ownership: abort and deadline retire the command's whole
 * process tree, and unconfirmed retirement keeps scratch. */
async function capture(command: string[], cwd = repo, timeoutMs = 60_000): Promise<CapturedResult> {
  try {
    const result = await startOwned(command, {
      cwd,
      signal: controller.signal,
      output: "pipe",
      timeoutMs,
      env: { ...process.env, TMPDIR: temporary, TMP: temporary, TEMP: temporary },
    }).result
    return { ...result, command }
  } catch (error) {
    if (error instanceof CommandCleanupError) safeToRemove = false
    throw error
  }
}
function assertCompleted({ command, exitCode, stopped, stdout, stderr }: CapturedResult): void {
  if (exitCode === 0 && !stopped) return
  const end = stopped ? "stopped before completion" : `exited ${exitCode}`
  assert.fail(`${command.join(" ")} ${end}\n${stdout}${stderr}`)
}
// The native-compared fixtures whose Waffle build links the sockets object. All open sockets but
// libc-ppoll, whose imports must match linux-parity-libc.test.ts's build, which always links it.
const socketComparedFixtures: ReadonlySet<string> = new Set([
  "libc-socket-poll",
  "libc-socket-unconnected",
  "libc-socket-refused-connect",
  "libc-poll-fd-state",
  "libc-memfd-seals",
  "libc-linux-events",
  "libc-statfs-parity",
  "libc-ppoll",
])
const preopenVariants = [
  ["patched", false],
  ["patched", true],
  ["stock", false],
  ["stock", true],
] as const

/** Checks the whole Rust bundle and that the staged command is the bundle's own bytes. */
function verifyRustSysrootBundle(directory: string): void {
  const verified = verifiedRustSysrootFixtures(
    join(directory, rustSysrootBundle),
    rustSysrootOptions(),
  )
  const command = verified.get(RUST_CWD_COMMAND_WASM)
  assert.ok(command, "the Rust sysroot bundle lacks the command-cwd proof")
  assert.deepEqual(
    new Uint8Array(readFileSync(join(directory, "command-cwd-rust.wasm"))),
    command,
    "command-cwd-rust.wasm differs from the receipted Rust bundle",
  )
}

async function resolveSysroot(): Promise<string> {
  const devSysroot = process.env.WAFFLE_DEV_SYSROOT
  if (devSysroot) {
    const resolved = resolve(devSysroot, "wasm32-wasip1")
    assert.ok(
      hasSysrootOutputs(resolved),
      `WAFFLE_DEV_SYSROOT is missing required sysroot outputs: ${resolved}`,
    )
    console.log(`Using local development wasi-libc sysroot: ${resolved}`)
    return resolved
  }
  const override = process.env.WASI_LIBC_SYSROOT_CACHE
  const recipe = override
    ? { root: monorepoRoot, waffle: repo, sysroot: override, env: process.env }
    : { root: monorepoRoot, waffle: repo, env: process.env }
  const [command, args] = wasiSysrootCommand(recipe)
  await run([command].concat(args))
  return wasiBuildConfiguration(recipe).sysroot
}

async function buildFixtures(): Promise<void> {
  const sysroot = await resolveSysroot()
  const threadsSysroot =
    developmentSysroot("wasm32-wasip1-threads") ??
    (await pinnedFixtureSysroot("wasm32-wasip1-threads", controller.signal))
  const processObject = join(sysroot, "lib/wasm32-wasip1/waffle-process.o")
  assert.ok(existsSync(processObject), `Missing libc profile object: ${processObject}`)
  const posixModes = join(repo, "tests/fixtures/posix-modes-guest.c")
  const preopenTasks: (() => Promise<void>)[] = preopenVariants.map(
    ([flavor, start]) =>
      async () => {
        const file = join(root, `${flavor}${start ? "-start" : ""}.wasm`)
        const args = [
          join(sdk, "bin/clang"),
          "--target=wasm32-wasip1",
          rawLink,
          "-O2",
          "-Wl,--initial-memory=262144",
          "-Wl,--max-memory=16777216",
          "-Wl,--export-memory",
        ]
        if (flavor === "patched") args.push(`--sysroot=${sysroot}`)
        if (start) args.push("-Wl,--import-memory")
        await run(args.concat([join(repo, "tests/fixtures/preopen-guest.c"), "-o", file]))
        if (start) {
          writeFileSync(
            file,
            addStartSection(new Uint8Array(await Bun.file(file).arrayBuffer()), "early_preopens"),
          )
        }
      },
  )
  const compileTasks: (() => Promise<void>)[] = [
    () =>
      run([
        join(sdk, "bin/clang"),
        "--target=wasm32-wasip1",
        rawLink,
        `--sysroot=${sysroot}`,
        "-O2",
        "-Wl,--max-memory=268435456",
        join(repo, "tests/fixtures/preview1-socket.c"),
        "-o",
        join(root, "socket.wasm"),
      ]),
    ...preopenTasks,
    () =>
      run([
        join(sdk, "bin/clang"),
        "--target=wasm32-wasip1",
        rawLink,
        "-O2",
        "-Wl,--max-memory=268435456",
        `--sysroot=${sysroot}`,
        processObject,
        join(repo, "tests/fixtures/wasi-command-guest.c"),
        "-o",
        join(root, "wasi-command-guest.wasm"),
      ]),
    async () => {
      await run([
        join(sdk, "bin/clang"),
        "--target=wasm32-wasip1",
        rawLink,
        `--sysroot=${sysroot}`,
        "-O2",
        "-Wl,--max-memory=268435456",
        join(repo, "tests/fixtures/command-cwd-guest.c"),
        processObject,
        "-o",
        join(root, "command-cwd-c.wasm"),
      ])
      await runOwnedToolOp({
        kind: "optimize-command-cwd",
        source: join(root, "command-cwd-c.wasm"),
        destination: join(root, "command-cwd-c-opt.wasm"),
        sdk,
        executable: wasmOptExecutable,
      })
    },
    async () => {
      // The Rust producer links the same sysroot and process profile as the C twin.
      const rust = join(root, rustSysrootBundle)
      await buildRustSysrootFixtures(rust, { ...rustSysrootOptions(), signal: controller.signal })
      await copyFile(join(rust, RUST_CWD_COMMAND_WASM), join(root, "command-cwd-rust.wasm"))
      await runOwnedToolOp({
        kind: "optimize-command-cwd",
        source: join(root, "command-cwd-rust.wasm"),
        destination: join(root, "command-cwd-rust-opt.wasm"),
        sdk,
        executable: wasmOptExecutable,
      })
    },
    () =>
      run([
        join(sdk, "bin/clang"),
        "--target=wasm32-wasip1",
        rawLink,
        `--sysroot=${sysroot}`,
        "-O2",
        "-Wall",
        "-Werror",
        "-Wl,--max-memory=268435456",
        posixModes,
        processObject,
        join(sysroot, "lib/wasm32-wasip1/waffle-sockets.o"),
        "-lwasi-emulated-mman",
        "-o",
        join(root, "posix-modes.wasm"),
      ]),
    () =>
      run([
        process.env.CC ?? "cc",
        "-O2",
        "-Wall",
        "-Werror",
        posixModes,
        "-o",
        join(root, "posix-modes-native"),
      ]),
    () =>
      run([
        join(sdk, "bin/clang"),
        "--target=wasm32-wasip1",
        rawLink,
        `--sysroot=${sysroot}`,
        "-O2",
        "-Wall",
        "-Werror",
        "-DPOSIX_MODES_PLAIN",
        "-Wl,--max-memory=268435456",
        posixModes,
        "-o",
        join(root, "posix-modes-plain.wasm"),
      ]),
    () =>
      run([
        join(sdk, "bin/clang"),
        "--target=wasm32-wasip1",
        rawLink,
        `--sysroot=${sysroot}`,
        "-mexec-model=reactor",
        "-O2",
        "-Wl,--max-memory=268435456",
        join(repo, "tests/fixtures/reactor-cwd-guest.c"),
        "-o",
        join(root, "reactor-cwd.wasm"),
      ]),
    () => buildProcessFixtures(sysroot, processObject),
    () => buildForkFixtures(forkToolRunner(), sysroot, processObject),
    () => buildContinuationFixtures(forkToolRunner(), sysroot, threadsSysroot.path),
    () => proveCommandStaging(sysroot, processObject),
    () => buildNativeComparedFixtures(sysroot, processObject),
    () =>
      buildThreadFixtures({
        repo,
        root,
        sdk,
        run,
        sysroot,
        signal: controller.signal,
      }),
    () => buildMmapSharedFixture(threadsSysroot.path),
    () => buildSplitLtoSjljFixtures(sysroot),
    () =>
      buildSignalFixtures(
        {
          repo,
          root,
          sdk,
          signal: controller.signal,
          s1bSignalFixture,
          s2aSignalFixture,
          s2bSignalFixture,
          s3TimersFixture,
          sigtimedwaitFixture,
          run,
          capture,
          assertCompleted,
        },
        sysroot,
        processObject,
      ),
  ]
  // Synchronize any rustup toolchain auto-install once before parallel rustc tasks run.
  await run([process.env.RUSTC ?? "rustc", "--version"])
  await runBounded(compileTasks, 6)
  // Together the modes and process fixtures call every profile hook.
  await runOwnedToolOp({ kind: "verify-posix-modes", root, sdk })
}

/** A copy of BYTES whose one `module.name` import is renamed to a name of the same length. */
function renameImport(
  bytes: Uint8Array,
  module: string,
  name: string,
  renamed: string,
): Uint8Array {
  assert.equal(renamed.length, name.length)
  const encode = (text: string) => [text.length].concat(Array.from(Buffer.from(text)))
  const needle = Buffer.from(encode(module).concat(encode(name)))
  const at = Buffer.from(bytes).indexOf(needle)
  assert.ok(at >= 0, `missing import ${module}.${name}`)
  assert.equal(Buffer.from(bytes).indexOf(needle, at + 1), -1, `ambiguous import ${module}.${name}`)
  const copy = Uint8Array.from(bytes)
  copy.set(Buffer.from(renamed), at + needle.length - name.length)
  return copy
}

/** The POSIX process fixture for Waffle and natively, plus the stock-WASI control. */
async function buildProcessFixtures(sysroot: string, processObject: string): Promise<void> {
  const locksObject = join(sysroot, "lib/wasm32-wasip1/waffle-locks.o")
  assert.ok(existsSync(processObject), `Missing process surface object: ${processObject}`)
  assert.ok(existsSync(locksObject), `Missing advisory lock object: ${locksObject}`)
  const wasm = [
    join(sdk, "bin/clang"),
    "--target=wasm32-wasip1",
    rawLink,
    `--sysroot=${sysroot}`,
    "-O2",
    "-Wall",
    "-Werror",
    "-Wl,--max-memory=268435456",
  ]
  await run(
    wasm.concat([
      join(repo, "tests/fixtures/libc-process.c"),
      processObject,
      locksObject,
      "-o",
      join(root, "libc-process.wasm"),
    ]),
  )
  await run(
    wasm.concat([
      "-D_GNU_SOURCE",
      `-DFIFO_HOLDER=${KERNEL_FIFO_HOLDER_PID}`,
      join(repo, "tests/fixtures/process-groups-guest.c"),
      processObject,
      "-o",
      join(root, "process-groups.wasm"),
    ]),
  )
  await run(
    wasm.concat([
      "-D_GNU_SOURCE",
      join(repo, "tests/fixtures/tty-libc-guest.c"),
      processObject,
      "-o",
      join(root, "tty-libc.wasm"),
    ]),
  )
  await run(
    wasm.concat([
      "-D_GNU_SOURCE",
      join(repo, "tests/fixtures/job-control-shell.c"),
      processObject,
      "-o",
      join(root, "job-control-shell.wasm"),
    ]),
  )
  await run([
    process.env.RUSTC ?? "rustc",
    "--edition=2024",
    "--target=wasm32-wasip1",
    "-O",
    "-C",
    "link-self-contained=no",
    "-C",
    "linker-flavor=gcc",
    "-C",
    `linker=${join(sdk, "bin/clang")}`,
    "-C",
    "link-arg=--target=wasm32-wasip1",
    "-C",
    `link-arg=--sysroot=${sysroot}`,
    "-C",
    "link-arg=-Wl,--max-memory=268435456",
    "-C",
    `link-arg=${rustProcessLink}`,
    join(repo, "tests/fixtures/tty-rust-layout.rs"),
    "-o",
    join(root, "tty-rust-layout.wasm"),
  ])
  await run(
    wasm.concat([
      join(repo, "tests/fixtures/libc-posix-spawn-exec.c"),
      processObject,
      locksObject,
      "-o",
      join(root, "libc-posix-spawn-exec.wasm"),
    ]),
  )
  await run(
    wasm.concat([
      join(repo, "tests/fixtures/libc-spawn-startup-obs.c"),
      processObject,
      "-o",
      join(root, "libc-spawn-startup-obs.wasm"),
    ]),
  )
  const buildersStock = join(root, "spawn-builders-stock.c")
  writeFileSync(
    buildersStock,
    [
      "#define _GNU_SOURCE",
      "#include <fcntl.h>",
      "#include <signal.h>",
      "#include <spawn.h>",
      "#include <stdio.h>",
      "int main(void) {",
      "  posix_spawnattr_t attr;",
      "  posix_spawn_file_actions_t fa;",
      "  sigset_t mask;",
      "  short flags = 0;",
      "  if (posix_spawnattr_init(&attr) != 0) return 1;",
      "  sigemptyset(&mask);",
      "  sigaddset(&mask, SIGUSR1);",
      "  if (posix_spawnattr_setsigmask(&attr, &mask) != 0) return 2;",
      "  if (posix_spawnattr_setsigdefault(&attr, &mask) != 0) return 3;",
      "  if (posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF) != 0) return 4;",
      "  if (posix_spawnattr_getflags(&attr, &flags) != 0 || flags != (POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF)) return 5;",
      "  if (posix_spawnattr_destroy(&attr) != 0) return 6;",
      "  if (posix_spawn_file_actions_init(&fa) != 0) return 7;",
      '  if (posix_spawn_file_actions_addopen(&fa, 5, "/tmp/x", O_RDONLY, 0) != 0) return 8;',
      "  if (posix_spawn_file_actions_adddup2(&fa, 5, 1) != 0) return 9;",
      "  if (posix_spawn_file_actions_addclose(&fa, 5) != 0) return 10;",
      '  if (posix_spawn_file_actions_addchdir_np(&fa, "/tmp") != 0) return 11;',
      "  if (posix_spawn_file_actions_addfchdir_np(&fa, 3) != 0) return 12;",
      "  if (posix_spawn_file_actions_addclosefrom_np(&fa, 8) != 0) return 13;",
      "  if (posix_spawn_file_actions_destroy(&fa) != 0) return 14;",
      '  printf("builders: ok\\n");',
      "  return 0;",
      "}",
      "",
    ].join("\n"),
  )
  await run(wasm.concat([buildersStock, "-o", join(root, "spawn-builders-stock.wasm")]))
  await run(
    wasm.concat([
      join(repo, "tests/fixtures/libc-cloexec-stock.c"),
      "-o",
      join(root, "libc-cloexec-stock.wasm"),
    ]),
  )
  await buildSocketFixtures({ repo, root, sdk, run }, sysroot, processObject, wasm)
  await run([
    process.env.CC ?? "cc",
    "-O2",
    "-Wall",
    "-Werror",
    join(repo, "tests/fixtures/libc-process.c"),
    "-o",
    join(root, "libc-process-native"),
  ])
  await run([
    process.env.CC ?? "cc",
    "-O2",
    "-Wall",
    "-Werror",
    join(repo, "tests/fixtures/libc-posix-spawn-exec.c"),
    "-o",
    join(root, "libc-posix-spawn-exec-native"),
  ])
  await verifySysWaitHeaderAndKillLinks(sysroot, processObject)
}

function forkToolRunner(): ForkToolRunner {
  return {
    repo,
    root,
    fixtures,
    sdk,
    wasmOptExecutable,
    run,
    capture,
    optimizeFork: (source, destination) =>
      runOwnedToolOp({
        kind: "optimize-fork",
        source,
        destination,
        sdk,
        executable: wasmOptExecutable,
      }),
  }
}

/**
 * Verifies `<sys/wait.h>` exposes `<signal.h>` without `-D_WASI_EMULATED_SIGNAL` (while keeping
 * `waitid` guarded), and proves `kill()` links with `waffle-process.o` regardless of link order
 * or `waffle-process.o` even when the caller references no signal setup function.
 */
async function verifySysWaitHeaderAndKillLinks(
  sysroot: string,
  processObject: string,
): Promise<void> {
  const clang = join(sdk, "bin/clang")
  const base = ["--target=wasm32-wasip1", `--sysroot=${sysroot}`, "-O2", "-Wall", "-Werror"]
  const waitOk = join(root, "sys-wait-signal-ok.c")
  writeFileSync(
    waitOk,
    [
      "#include <sys/wait.h>",
      "int check_wait_signal(int status) {",
      "  sigset_t set;",
      "  struct sigaction sa;",
      "  int (*kill_fn)(pid_t, int) = kill;",
      "  (void)sa;",
      "  (void)kill_fn;",
      "  return sigemptyset(&set) + (SIGKILL > 0) + WIFEXITED(status);",
      "}",
      "",
    ].join("\n"),
  )
  await run(
    [clang].concat(base, ["-D_POSIX_C_SOURCE=200809L", "-c", waitOk, "-o", join(root, "wait.o")]),
  )

  const waitIdAllowed = join(root, "sys-wait-waitid-allowed.c")
  writeFileSync(
    waitIdAllowed,
    [
      "#include <sys/wait.h>",
      "int call_waitid(siginfo_t *si) { return waitid(P_PID, 1, si, WEXITED | WSTOPPED | WCONTINUED | WNOWAIT); }",
      "pid_t call_wait(int *st) { return wait(st); }",
      "",
    ].join("\n"),
  )
  await run(
    [clang].concat(base, [
      "-D_POSIX_C_SOURCE=200809L",
      "-c",
      waitIdAllowed,
      "-o",
      join(root, "waitid.o"),
    ]),
  )

  const waitExtensions = join(root, "sys-wait-extensions.c")
  writeFileSync(
    waitExtensions,
    [
      "#include <sys/wait.h>",
      "pid_t call_wait4(void) { return wait4(-1, 0, 0, 0); }",
      "pid_t call_wait3(void) { return wait3(0, 0, 0); }",
      "",
    ].join("\n"),
  )
  await run(
    [clang].concat(base, ["-D_GNU_SOURCE", "-c", waitExtensions, "-o", join(root, "wait-gnu.o")]),
  )
  const wait4Result = await capture(
    [clang].concat(base, [
      "-D_POSIX_C_SOURCE=200809L",
      "-c",
      waitExtensions,
      "-o",
      join(root, "wait4.o"),
    ]),
  )
  assert.notEqual(wait4Result.exitCode, 0, "wait3 and wait4 require GNU or BSD extensions")

  const killOnly = join(root, "kill-only.c")
  writeFileSync(
    killOnly,
    [
      "#define _POSIX_C_SOURCE 200809L",
      "#include <stdio.h>",
      "#include <sys/wait.h>",
      "#include <unistd.h>",
      "int main(void) {",
      '  printf("probe %d\\n", kill(getpid(), 0));',
      "  fflush(stdout);",
      "  kill(getpid(), SIGTERM);",
      "  return 99;",
      "}",
      "",
    ].join("\n"),
  )
  const linkBase = [clang].concat(base, [rawLink, "-Wl,--max-memory=268435456"])
  await run(linkBase.concat([killOnly, processObject, "-o", join(root, "kill-only.wasm")]))
  await run(
    linkBase.concat([processObject, killOnly, "-o", join(root, "kill-only-reordered.wasm")]),
  )
}

/** Native Linux is the oracle: the Waffle runs must print exactly what it prints. */
async function runProcessFixtures(): Promise<void> {
  const expected = readFileSync(join(repo, "tests/fixtures/libc-process.expected"), "utf8")
  // The fixture forks children and a grandchild, so the owner must retire all of them.
  const native = await capture([join(fixtures, "libc-process-native")])
  assertCompleted(native)
  assert.equal(native.stdout, expected)
  const spawnExpected = readFileSync(
    join(repo, "tests/fixtures/libc-posix-spawn-exec.expected"),
    "utf8",
  )
  const spawnNative = await capture([join(fixtures, "libc-posix-spawn-exec-native")])
  assertCompleted(spawnNative)
  assert.equal(spawnNative.stderr, "")
  assert.equal(spawnNative.stdout, spawnExpected)
  const stock = new WebAssembly.Module(readFileSync(join(fixtures, "libc-cloexec-stock.wasm")))
  assert.deepEqual(
    WebAssembly.Module.imports(stock).filter(
      (entry) =>
        entry.module === WasmImportModule.RuntimeProc ||
        entry.module === WasmImportModule.RuntimeFs,
    ),
    [],
  )
  const buildersStock = new WebAssembly.Module(
    readFileSync(join(fixtures, "spawn-builders-stock.wasm")),
  )
  assert.deepEqual(
    WebAssembly.Module.imports(buildersStock).filter(
      (entry) =>
        entry.module === WasmImportModule.RuntimeProc ||
        entry.module === WasmImportModule.RuntimeFs,
    ),
    [],
  )
  const buildersRun = await capture([
    wasmtimeExecutable,
    "run",
    join(fixtures, "spawn-builders-stock.wasm"),
  ])
  assertCompleted(buildersRun)
  assert.equal(buildersRun.stdout, "builders: ok\n")
  await verifySpawnStartupObservation(
    new Uint8Array(readFileSync(join(fixtures, "libc-spawn-startup-obs.wasm"))),
  )
  const control = await capture([
    wasmtimeExecutable,
    "run",
    "--dir",
    `${root}::/`,
    join(fixtures, "libc-cloexec-stock.wasm"),
  ])
  assertCompleted(control)
  assert.equal(
    control.stdout,
    "open: 1\nF_GETFD: 1\nF_SETFD: 0\nF_DUPFD: -1 EINVAL\nF_SETLK: -1 ENOTSUP\nflock: -1 ENOTSUP\n",
  )
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    workers: { fs: new URL("../browser/fs-worker.ts", import.meta.url) },
  })
  try {
    const preview1 = new URL("../browser/preview1-worker.ts", import.meta.url).href
    runtime.registerAdapter("kill-only", (context, service) =>
      service.launchWorker(context, {
        worker: preview1,
        request: { module: context.module, args: context.request.argv, env: context.request.env },
      }),
    )
    for (const name of ["kill-only.wasm", "kill-only-reordered.wasm"]) {
      const source = new Uint8Array(readFileSync(join(fixtures, name)))
      const compiled = new WebAssembly.Module(source)
      const imported = WebAssembly.Module.imports(compiled)
      const exported = WebAssembly.Module.exports(compiled)
      assert.ok(
        imported.some(
          (entry) => entry.module === WasmImportModule.RuntimeProc && entry.name === "kill",
        ),
        `${name}: kill-only guest must import runtime_proc.kill`,
      )
      assert.ok(
        !imported.some(
          (entry) => entry.module === WasmImportModule.RuntimeProc && entry.name === "claim_signal",
        ),
        `${name}: kill-only guest must not pull signal handler dispatch imports`,
      )
      assert.ok(
        !exported.some((entry) => entry.name === "__waffle_signal_dispatch"),
        `${name}: kill-only guest must not export __waffle_signal_dispatch`,
      )
      const path = `/bin/${name}`
      runtime.registerProgram(path, { adapter: "kill-only", source })
      await runtime.filesystem.writeFile(path, source, { mode: 0o755 })
      const runResult = await runtime.run(path, [], { deadlineMs: 30_000 })
      assert.equal(new TextDecoder().decode(runResult.stdout.bytes), "probe 0\n", name)
      assert.deepEqual(runResult.exit, { kind: "signaled", code: 15, status: 143 }, name)
    }
  } finally {
    await runtime.dispose()
  }
}

async function buildNativeComparedFixtures(sysroot: string, processObject: string) {
  const socketsObject = join(sysroot, "lib/wasm32-wasip1/waffle-sockets.o")
  for (const name of nativeComparedFixtures) {
    const source = join(repo, `tests/fixtures/${name}.c`)
    const objects = [processObject].concat(socketComparedFixtures.has(name) ? [socketsObject] : [])
    await run(
      [
        join(sdk, "bin/clang"),
        "--target=wasm32-wasip1",
        rawLink,
        `--sysroot=${sysroot}`,
        "-O2",
        "-Wall",
        "-Werror",
        "-Wl,--max-memory=268435456",
        source,
      ].concat(objects, ["-o", join(root, `${name}.wasm`)]),
    )
  }
  for (const name of (nativeComparedFixtures as readonly string[]).concat(
    nativeOnlyFixtures,
    forkProcFixtures,
  )) {
    const source = join(repo, `tests/fixtures/${name}.c`)
    await run([
      process.env.CC ?? "cc",
      "-O2",
      "-Wall",
      "-Werror",
      source,
      "-o",
      join(root, `${name}-native`),
    ])
  }
}

/** Non-threaded shared-memory C fixture exercising live MAP_SHARED, memfd seals, and shm_open. */
async function buildMmapSharedFixture(threadsSysroot: string): Promise<void> {
  const target = "wasm32-wasip1-threads"
  const source = join(repo, "tests/fixtures/libc-mmap-shared.c")
  await run([
    join(sdk, "bin/clang"),
    `--target=${target}`,
    rawLink,
    `--sysroot=${threadsSysroot}`,
    "-matomics",
    "-mbulk-memory",
    "-O2",
    "-Wall",
    "-Werror",
    "-Wl,--import-memory,--shared-memory,--max-memory=268435456",
    source,
    join(threadsSysroot, `lib/${target}/waffle-process.o`),
    "-lwasi-emulated-mman",
    "-o",
    join(root, "libc-mmap-shared.wasm"),
  ])
  await run([
    process.env.CC ?? "cc",
    "-O2",
    "-Wall",
    "-Werror",
    source,
    "-o",
    join(root, "libc-mmap-shared-native"),
  ])
}

/** Whether a module defines a Wasm TAG section or imports a tag: exnref setjmp throws a tag. */
async function hasExceptionTag(path: string, bytes: Uint8Array<ArrayBuffer>): Promise<boolean> {
  const imported = WebAssembly.Module.imports(new WebAssembly.Module(bytes)).some(
    (entry) => String(entry.kind) === "tag",
  )
  if (imported) return true
  const headers = await capture([join(sdk, "bin/llvm-objdump"), "--section-headers", path])
  assertCompleted(headers)
  return /^\s*\d+\s+TAG\s+[0-9a-f]+/m.test(headers.stdout)
}

/**
 * Compiles setjmp code as one -flto object and links both the exnref guest (with the shared
 * recipe's flags) and the legacy-EH negative control (without `-wasm-use-legacy-eh=false`),
 * plus the native oracle binary.
 */
async function buildSplitLtoSjljFixtures(sysroot: string): Promise<void> {
  const clang = join(sdk, "bin/clang")
  const target = ["--target=wasm32-wasip1", `--sysroot=${sysroot}`, "-O2", "-flto"]
  const source = join(repo, `tests/fixtures/${sjljFixture}.c`)
  const object = join(root, `${sjljFixture}.o`)
  await run(
    [clang].concat(target, ["-Wall", "-Werror", "-c"], wasiSjljCompileFlags, [
      source,
      "-o",
      object,
    ]),
  )
  const link = (flags: readonly string[], output: string) =>
    run(
      [clang].concat(target, [rawLink, "-Wl,--max-memory=268435456", object], flags, [
        "-o",
        output,
      ]),
    )

  await link(wasiSjljLinkFlags, join(root, `${sjljFixture}.wasm`))
  const withoutExnref = wasiSjljLinkFlags.filter(
    (flag) => flag !== "-Wl,-mllvm,-wasm-use-legacy-eh=false",
  )
  assert.equal(withoutExnref.length, wasiSjljLinkFlags.length - 1)
  await link(withoutExnref, join(root, sjljLegacyArtifact))

  await run([
    process.env.CC ?? "cc",
    "-O2",
    "-Wall",
    "-Werror",
    source,
    "-o",
    join(root, `${sjljFixture}-native`),
  ])
}

/**
 * Runs on both cold builds and warm fixture cache hits: verifies the exception tag, modern
 * exnref acceptance by Waffle's interrupt rewriter, Wasmtime output parity, and rejection of
 * the cached legacy-EH negative control.
 */
async function verifySplitLtoSjljFixtures(): Promise<void> {
  const guest = join(fixtures, `${sjljFixture}.wasm`)
  const bytes = readFileSync(guest)
  assert.ok(await hasExceptionTag(guest, bytes), "the -flto setjmp guest has no exception tag")
  rewriteInterrupts(bytes)
  // A second engine runs the exnref longjmp round trip before the browser runs.
  const wasmtime = await capture([wasmtimeExecutable, "run", "-W", "exceptions=y", guest])
  assertCompleted(wasmtime)
  assert.equal(
    wasmtime.stdout,
    readFileSync(join(repo, `tests/fixtures/${sjljFixture}.expected`), "utf8"),
  )

  const legacy = join(fixtures, sjljLegacyArtifact)
  assert.throws(() => rewriteInterrupts(readFileSync(legacy)), /legacy EH/)
}

/** Native Linux is the oracle: real Waffle Workers in every engine must print the same bytes.
 * The process fixture's native run is checked by runProcessFixtures, which retires its forks. */
async function runNativeComparedOracles(): Promise<void> {
  for (const name of nativeOracles) {
    const expected = readFileSync(join(repo, `tests/fixtures/${name}.expected`), "utf8")
    const cwd = mkdtempSync(join(root, `${name}-native-`))
    const native = await capture([join(fixtures, `${name}-native`)], cwd)
    assertCompleted(native)
    assert.equal(native.stderr, "")
    assert.equal(native.stdout, expected)
    if (name !== "libc-pipe-fstat") continue
    const extra = mkdtempSync(join(root, "host-pipe-native-"))
    const pipe = await capture([join(fixtures, `${name}-native`), HostCwd.Pipe], extra)
    assertCompleted(pipe)
    assert.equal(pipe.stderr, "")
    assert.equal(pipe.stdout, anonymousPipeOutput(expected))
    assert.equal(readFileSync(join(extra, "opened-relative"), "utf8"), "child")
  }
}

/** The fixtures every Waffle host runs against their native output: three engines and Node. */
export function workerOracleFixtureArgs(): string[] {
  return ["libc-process", "libc-posix-spawn-exec"]
    .concat(nativeComparedFixtures, [
      sjljFixture,
      s1bSignalFixture,
      s2aSignalFixture,
      s2bSignalFixture,
      s3TimersFixture,
      sigtimedwaitFixture,
    ])
    .flatMap((name) => ["--fixture", name])
}

async function runLibcFixtureBrowserRunner(): Promise<void> {
  await run(
    ["bun", join(repo, "tests/libc-fixture-browser-runner.ts")].concat(workerOracleFixtureArgs(), [
      "chromium",
      "firefox",
      "webkit",
    ]),
    { ...process.env, WAFFLE_LIBC_FIXTURES: fixtures, WASI_LIBC_SCRATCH_ROOT: scratch },
  )
}

/**
 * The same fixtures under Node through `nodeWorkers()`, against the packed package. Packing
 * rebuilds `dist/`, so this runs after every other check rather than beside them.
 */
async function runLibcFixtureNodeHost(): Promise<void> {
  await run(
    [
      "bun",
      join(repo, "tests/node-host/conformance.ts"),
      `--${NODE_HOST_LIBC_OPTION}`,
      fixtures,
    ].concat(workerOracleFixtureArgs()),
  )
}

// The same source natively on Linux states the semantics the Waffle runs must match. The spawn
// and exec cases start further processes, so each case runs under the owned command runner.
async function runNativeSignalCases(): Promise<void> {
  const native = join(root, "signal-guest-native")
  const source = join(repo, "tests/fixtures/signal-guest.c")
  await run([process.env.CC ?? "cc", "-O2", "-Wall", "-Werror", source, "-o", native])
  for (const { name, stdout, end } of signalCases) {
    const result = await capture([native, name])
    assert.equal(result.stopped, false, `${name} stopped before completion\n${result.stderr}`)
    // A process a signal ended reports 128 + signal; no case exits with a status above 128.
    const ended = result.exitCode > 128 ? 128 - result.exitCode : result.exitCode
    assert.deepEqual({ name, stdout: result.stdout, end: ended }, { name, stdout, end })
  }
}

// A second SIGUSR1 sent between libc's dequeue and its SA_RESETHAND handler waits for the
// handler's mask: the handler runs, then restoring the mask ends the process.
async function runSteppedResetHandler(path: string): Promise<void> {
  const host = join(repo, "tests/fixtures/signal-step-host.ts")
  const result = await capture(["node", "--disable-warning=ExperimentalWarning", host, path])
  assert.equal(result.stopped, false, `stepped reset stopped before completion\n${result.stderr}`)
  assert.deepEqual(
    { stdout: result.stdout, status: result.exitCode },
    { stdout: "handler\n", status: 128 + 10 },
    result.stderr,
  )
}

// Linked without waffle-process.o or a signal call, abort stays a trap on a stock WASI host.
async function runAbortGuest(path: string): Promise<void> {
  const result = await capture([wasmtimeExecutable, "run", path])
  assert.equal(result.stopped, false, `abort guest stopped before completion\n${result.stderr}`)
  assert.notEqual(result.exitCode, 0, "abort returned")
  assert.match(result.stderr, /unreachable/, "abort did not trap")
}

async function proveCommandStaging(sysroot: string, processObject: string) {
  const common = [
    join(sdk, "bin/clang"),
    "--target=wasm32-wasip1",
    rawLink,
    `--sysroot=${sysroot}`,
    "-O2",
    "-Wl,--max-memory=268435456",
    join(repo, "tests/fixtures/command-cwd-guest.c"),
    processObject,
  ]
  const plain = join(root, "command-cwd-plain-main.wasm")
  const staged = join(root, "command-cwd-plain-main-staged.wasm")
  await run(common.concat(["-DWAFFLE_TEST_PLAIN_MAIN", "-o", plain]))
  await runOwnedToolOp({
    kind: "stage-command-cwd",
    plain,
    staged,
    sdk,
    executable: wasmOptExecutable,
  })
  const runner = resolve(monorepoRoot, "tools/program-wasi-command.ts")
  const result = await capture(["node", runner, "--cwd", "/next", "--", staged])
  assertCompleted(result)
  assert.equal(result.stdout, "/next\n")
}

async function runVfsStockRouteProof(vfsWasmPath: string): Promise<void> {
  const bytes = guestFixture()
  writeFileSync(vfsWasmPath, bytes)
  await runOwnedToolOp({
    kind: "verify-inventory",
    artifacts: [{ routeId: "waffle-vfs-benchmark-guest", wasmPath: vfsWasmPath }],
    sdk,
  })
  const io = new GuestIO(new MemFS(), new WebAssembly.Module(bytes))
  try {
    await io.mkdir("/bench")
    await io.write("/bench/item.txt", new TextEncoder().encode("stock-vfs"))
    assert.equal((await io.stat("/bench/item.txt")).size, 9)
    assert.equal(new TextDecoder().decode(await io.read("/bench/item.txt")), "stock-vfs")
    assert.deepEqual(await io.readdir("/bench"), ["item.txt"])
    await io.rename("/bench/item.txt", "/bench/moved.txt")
    await io.remove("/bench")
  } finally {
    io.dispose()
  }
}

async function runCommandHarnessProof(
  wasmPath: string,
  preopenRoot: string,
  cwd: string,
  pwd?: string,
  first?: string,
): Promise<void> {
  const runner = resolve(monorepoRoot, "tools/program-wasi-command.ts")
  const args = ["node", "--disable-warning=ExperimentalWarning", runner, "--cwd", cwd]
  if (pwd !== undefined) args.push("--env", `PWD=${pwd}`)
  const expectedPwd = pwd ?? "<unset>"
  const directory = join(preopenRoot, cwd)
  for (const step of ["ctor", "main"]) {
    rmSync(join(directory, `${step}-to.txt`), { force: true })
    writeFileSync(join(directory, `${step}-from.txt`), step)
  }
  // The same cwd is visible before main even when the host grants no directory access.
  const denied = await capture(args.concat("--", wasmPath, "--stdout-only"))
  assertCompleted(denied)
  assert.equal(
    denied.stdout,
    `ctor_cwd=${cwd}\nmain_cwd=${cwd}\npwd=${expectedPwd}\nctor_fs_denied=1\nmain_fs_denied=1\n`,
  )
  if (first) args.push("--env", `CWD_FIRST=${first}`)
  const result = await capture(args.concat("--dir", `/=${preopenRoot}`, "--", wasmPath))
  assertCompleted(result)
  assert.equal(
    result.stdout,
    `ctor_cwd=${cwd}\nctor_rel=deep-node\nctor_rename=0\nmain_cwd=${cwd}\nmain_rel=deep-node\n` +
      `main_rename=0\npwd=${expectedPwd}\n`,
  )
  for (const step of ["ctor", "main"]) {
    assert.equal(readFileSync(join(directory, `${step}-to.txt`), "utf8"), step)
    assert.equal(existsSync(join(directory, `${step}-from.txt`)), false)
  }
}

const cwdGuests = [
  "command-cwd-c.wasm",
  "command-cwd-c-opt.wasm",
  "command-cwd-rust.wasm",
  "command-cwd-rust-opt.wasm",
] as const

async function verifyCommandHarnessGuests(): Promise<void> {
  for (const guest of cwdGuests) {
    const source = join(fixtures, guest)
    const prepared = join(root, "prepared-" + guest)
    // Match the default launcher's exact transformation on the same input bytes.
    writeFileSync(prepared, rewriteInterrupts(readFileSync(source)))
    for (const path of [source, prepared]) await exerciseCommandLookups(path)
  }
}

async function exerciseCommandLookups(path: string): Promise<void> {
  for (const first of [undefined, "change", "open"]) {
    await runCommandHarnessProof(path, root, "/workspace/深", undefined, first)
    await runCommandHarnessProof(path, root, "/workspace/深", "/forged", first)
  }
}

async function runHostVerification(continuations: () => Promise<void>): Promise<void> {
  const tasks: (() => Promise<void>)[] = [
    () =>
      run(
        [
          "bun",
          "test",
          "--parallel=4",
          "./tests/wasi-libc.test.ts",
          "./tests/libc-cwd-routing.test.ts",
          "./tests/libc-root-paths.test.ts",
          "./tests/preview1-socket-libc.test.ts",
          "./tests/signal-libc.test.ts",
          "./tests/sigqueue.test.ts",
          "./tests/posix-modes-libc.test.ts",
          "./tests/mmap-shared-libc.test.ts",
          "./tests/process-groups-libc.test.ts",
          "./tests/tty-libc.test.ts",
          "./tests/fork-libc.test.ts",
          "./tests/sockets-libc.test.ts",
          "./tests/network-egress-libc.test.ts",
          "./tests/network-egress-udp-libc.test.ts",
          "./tests/dns-libc.test.ts",
          "./tests/dns-relay-libc.test.ts",
          "./tests/lookup-parity-libc.test.ts",
          "./tests/linux-parity-libc.test.ts",
          "./tests/popen-libc.test.ts",
        ],
        { ...process.env, WAFFLE_LIBC_FIXTURES: fixtures, WASI_LIBC_SCRATCH_ROOT: scratch },
      ),
    continuations,
    () => runThreadFixtures({ repo, built: fixtures, run, signal: controller.signal }),
    () => runVfsStockRouteProof(join(root, "vfs-guest.wasm")),
    () =>
      run(
        inPublicLoopback(["bun", "test", "./tests/udp-relay-libc.test.ts"]),
        publicLoopbackEnv({
          ...process.env,
          WAFFLE_LIBC_FIXTURES: fixtures,
          WASI_LIBC_SCRATCH_ROOT: scratch,
        }),
      ),
    ...forkArtifactBatches().map(
      (batch) => () => runOwnedToolOp({ kind: VERIFY_FORK_ARTIFACTS, root: fixtures, sdk, batch }),
    ),
    () => runNativeSignalCases(),
    () => runSteppedResetHandler(join(fixtures, "signal-guest.wasm")),
    () => runAbortGuest(join(fixtures, "abort-guest.wasm")),
    () => run([wasmtimeExecutable, "run", "--dir", `${root}::/`, join(fixtures, "patched.wasm")]),
    () =>
      // A second stock host proves that the patch adds no Waffle-only import requirement.
      run([
        "node",
        "--disable-warning=ExperimentalWarning",
        join(repo, "tests/fixtures/preopen-node-host.ts"),
        join(fixtures, "patched.wasm"),
        root,
      ]),
    () =>
      run([
        "node",
        "--disable-warning=ExperimentalWarning",
        join(repo, "tests/fixtures/wasi-command-host.ts"),
        join(fixtures, "wasi-command-guest.wasm"),
        root,
      ]),
    () => runProcessFixtures(),
    async () => {
      for (const [file, expectedOut] of [
        ["libc-sockets-stock.wasm", "libc-sockets-stock: ok\n"],
        ["libc-sockets-gc-unused.wasm", "libc-sockets-gc: ok\n"],
      ] as const) {
        const res = await capture([wasmtimeExecutable, "run", join(fixtures, file)])
        assertCompleted(res)
        assert.equal(res.stdout, expectedOut, file)
      }
    },
    () => verifySplitLtoSjljFixtures(),
    () => runNativeComparedOracles(),
    verifyCommandHarnessGuests,
  ]
  await runBounded(tasks, 4)
}

async function runVerificationPhase(): Promise<void> {
  const fork = await prepareContinuationGate(forkToolRunner(), scratch, controller.signal)
  await runBounded(
    [
      fork.browsers,
      () => runHostVerification(fork.host),
      runLibcFixtureBrowserRunner,
      () =>
        run(["bun", "tests/signal-libc-browser-runner.ts", "chromium", "firefox", "webkit"], {
          ...process.env,
          WAFFLE_LIBC_FIXTURES: fixtures,
          WASI_LIBC_SCRATCH_ROOT: scratch,
        }),
      () =>
        run(
          [
            "bun",
            join(repo, "tests/posix-modes-browser-runner.ts"),
            "chromium",
            "firefox",
            "webkit",
          ],
          { ...process.env, WAFFLE_LIBC_FIXTURES: fixtures, STORAGE_SCRATCH_ROOT: scratch },
        ),
      () =>
        run(
          [
            "bun",
            join(repo, "tests/udp-egress-browser-runner.ts"),
            "chromium",
            "firefox",
            "webkit",
          ],
          { ...process.env, WAFFLE_LIBC_FIXTURES: fixtures, WASI_LIBC_SCRATCH_ROOT: scratch },
        ),
      () =>
        run(
          inPublicLoopback([
            "bun",
            join(repo, "tests/udp-relay-browser-runner.ts"),
            "chromium",
            "firefox",
            "webkit",
          ]),
          publicLoopbackEnv({
            ...process.env,
            WAFFLE_LIBC_FIXTURES: fixtures,
            WASI_LIBC_SCRATCH_ROOT: scratch,
          }),
        ),
      () =>
        run(["bun", join(repo, "tests/dns-browser-runner.ts"), "chromium", "firefox", "webkit"], {
          ...process.env,
          WAFFLE_LIBC_FIXTURES: fixtures,
          WASI_LIBC_SCRATCH_ROOT: scratch,
        }),
      () =>
        run(
          [
            "bun",
            join(repo, "tests/linux-parity-libc-browser-runner.ts"),
            "--threaded-only",
            "chromium",
            "firefox",
            "webkit",
          ],
          {
            ...process.env,
            WAFFLE_LIBC_FIXTURES: fixtures,
            WASI_LIBC_SCRATCH_ROOT: scratch,
          },
        ),
      () =>
        run(
          [
            "bun",
            join(repo, "tests/popen-libc-browser-runner.ts"),
            "chromium",
            "firefox",
            "webkit",
          ],
          {
            ...process.env,
            WAFFLE_LIBC_FIXTURES: fixtures,
            WASI_LIBC_SCRATCH_ROOT: scratch,
          },
        ),
    ],
    4,
  )
  await runLibcFixtureNodeHost()
}

async function runSetupPhase(): Promise<void> {
  const version = await capture([wasmtimeExecutable, "--version"])
  assert.ok(
    version.exitCode === 0 &&
      version.stdout.trim().split(/\s+/, 2).join(" ") === `wasmtime ${wasmtimeVersion}`,
    wasmtimeHint,
  )
  if (fixtures === root) await buildFixtures()
  else console.log(`Using cached wasi-libc fixtures: ${fixtures}`)
  verifyRustSysrootBundle(fixtures)
  verifyLibcFixtureImports(fixtures, cachedFixtureFiles())
  await runOwnedToolOp({
    kind: "verify-inventory",
    artifacts: linkedInventoryFixtures.map((file) => ({
      routeId: libcFixtureRoute(file).id,
      wasmPath: join(fixtures, file),
    })),
    sdk,
  })
  // Populate shared scratch fixture files before starting parallel verification readers.
  writeFileSync(join(root, "fixture"), "fixture")
  writeFileSync(join(root, "rel.txt"), "root-decoy")
  mkdirSync(join(root, "forged"), { recursive: true })
  writeFileSync(join(root, "forged/rel.txt"), "forged-decoy")
  mkdirSync(join(root, "workspace/深"), { recursive: true })
  writeFileSync(join(root, "workspace/深/rel.txt"), "deep-node")
}

async function runMain(): Promise<void> {
  sdk = resolveWasiSdk(readWasiLibcPin(repo)).sdk
  const wasmtime = Bun.which(process.env.WASMTIME ?? "wasmtime")
  if (!wasmtime) throw new Error(wasmtimeHint)
  wasmtimeExecutable = wasmtime
  wasmOptExecutable = programOptimizerPath(monorepoRoot, process.env, { searchPath: true })
  verifyProgramOptimizer(wasmOptExecutable)
  root = mkdtempSync(join(scratch, "waffle-preopen-test-"))
  temporary = join(root, "tmp")
  mkdirSync(temporary)
  const interrupt = () => {
    controller.abort(new Error("wasi-libc run interrupted"))
  }
  process.on("SIGINT", interrupt)
  process.on("SIGTERM", interrupt)

  const devSysrootActive = Boolean(process.env.WAFFLE_DEV_SYSROOT)
  const cache = devSysrootActive ? undefined : process.env.WASI_LIBC_FIXTURE_CACHE
  fixtures = cache && existsSync(cache) ? cache : root
  try {
    await runLibcPhases({
      signal: controller.signal,
      setup: runSetupPhase,
      verify: runVerificationPhase,
      publishCache: async () => {
        if (!cache || fixtures !== root) return
        await publishFixtureCacheStaged({
          sourceDir: root,
          cacheDir: cache,
          files: cachedFixtureFiles(),
          signal: controller.signal,
        })
      },
    })
  } catch (error) {
    if (error instanceof CommandCleanupError) safeToRemove = false
    throw error
  } finally {
    process.removeListener("SIGINT", interrupt)
    process.removeListener("SIGTERM", interrupt)
    if (safeToRemove) rmSync(root, { recursive: true, force: true })
    else console.error(`Cleanup did not finish; retained scratch: ${root}`)
  }
}

if (import.meta.main) {
  if (process.argv[2] === "--tool-op") {
    runToolOp(JSON.parse(process.argv[3]!) as ToolOp)
  } else {
    await runMain()
  }
}
