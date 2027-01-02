// Extracted from bash-web 9ef027d7's wasi-build.ts and verify-wasi-guests.ts.
// Family recipes own their sources, patches, packaging and notices.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createRequire } from "node:module"
import { basename, dirname, resolve } from "node:path"
import {
  assertSeparateSource,
  optimizeProgram,
  resolveOptimizerTimeout,
  verifyCommandTables,
  type ProgramOptimizationLevel,
} from "./program-optimize.ts"
import {
  CWD_ROUTE_IMPORT,
  WASM_MEMORY_NAME,
  WasiThreads,
  WasmImportKind,
  WasmImportModule,
  WasmJsKind,
  WasmSection,
  WasmValType,
} from "./wasm-format.ts"
import {
  admittedMaximumPages,
  PROGRAM_MAX_MEMORY_PAGES,
  SHARED_MEMORY_MAX_PAGES,
  THREAD_DEFAULT_MEMORY_PAGES,
} from "./shared-memory-limits.ts"
import {
  programBytesIdentity,
  transformationProvenance,
  validateProgramDerivation,
  type ProgramPreparation,
  type ProgramStepFile,
  type ProgramStepOperation,
} from "./program-derivation.ts"
import {
  packedPreparation,
  programCopySuffixes,
  type PackedProgramOperation,
  type PackingRuntime,
  type ProgramPackOptions,
} from "./program-pack.ts"
import {
  programSymbols,
  programSymbolsExtractorSha256,
  programSymbolsOperation,
  programSymbolsReference,
} from "./program-symbols.ts"
import {
  preparationContract,
  preparedModuleSuffix,
  storeNotesAddress,
  validatePreparation,
  wafflifyIdentity,
  type WafflifyOptions,
  type WafflifyProcessOperation,
  type PreparationRuntime,
  type ProcessProgram,
} from "./program-preparation.ts"
import { verifyRouteType } from "./program-fork-wasm.ts"
import {
  ForkProfileMode,
  verifyForkProfile,
  type ForkProfileVerification,
} from "./program-fork-verifier.ts"
import {
  resolveWasiSdk,
  DEFAULT_WASI_TARGET,
  hasSysrootOutputs,
  parseSysrootArgs,
  readWasiLibcPin,
  WASI_THREADS_TARGET,
  wasiSysrootOutputs,
  type WasiLibcPin,
  type WasiTarget,
} from "./wasi-libc-install.ts"
export {
  programBytesIdentity,
  transformationProvenance,
  validateProgramDerivation,
  type ProgramPreparation,
}
export {
  DEFAULT_OPTIMIZER_TIMEOUT_MS,
  MAX_OPTIMIZER_TIMEOUT_MS,
  programReleaseEnvironment,
  programCOptimizationFlags,
  programOptimizerPath,
  programOptimizer,
  programOptimizationEnvironment,
  programOptimizationFlags,
  ProgramOptimizationLevel,
  programOptimizationPolicy,
} from "./program-optimize.ts"
export {
  parseWasiLibcPin,
  parseWasiTarget,
  findWasiSdk,
  resolveWasiSdk,
} from "./wasi-libc-install.ts"
export { releaseDownload, type ReleaseDownloadOptions } from "./ci-release-download.ts"
export { installRustSdk, type RustSdk, type RustSdkOptions } from "./rust-sdk/installation.ts"
export {
  GO_MAXIMUM_PAGES,
  goArchive,
  goBuildEnvironment,
  installGo,
  overlayGo,
  type GoSdk,
} from "./go-sdk/sdk.ts"
export {
  admittedMaximumPages,
  SHARED_MEMORY_MAX_PAGES,
  THREAD_DEFAULT_MEMORY_PAGES,
} from "./shared-memory-limits.ts"
export {
  createDeterministicTarGz,
  readDeterministicTarGz,
  readDeterministicTarGzEntries,
  readUpstreamTarGzFile,
  assertInternalRelativeSymlink,
  type ParsedTarArchive,
  type TarEntry,
} from "./tar-gz.ts"
export type { WafflifyProcessOperation } from "./program-preparation.ts"
export type { PackedProgramOperation, ProgramCopies, ProgramPackOptions } from "./program-pack.ts"
export type { ForkProfileVerification, WasiLibcPin, WasiTarget }
export { hasSysrootOutputs, readWasiLibcPin, wasiSysrootOutputs }
import { fileURLToPath } from "node:url"
import {
  brotliCompressSync,
  brotliDecompressSync,
  constants as zlibConstants,
  gunzipSync,
  gzipSync,
} from "node:zlib"

type Environment = NodeJS.ProcessEnv
const helper = fileURLToPath(import.meta.url)
/** The target Waffle programs build for unless a recipe names the threads sysroot. */
export const rustProcessLink = "--config=" + resolve(import.meta.dirname, "waffle-process.cfg")
export const wasiTarget = DEFAULT_WASI_TARGET
export { ForkProfileMode, WASI_THREADS_TARGET }

const WASM_PAGE_BYTES = 65_536
/** Default program limit. A recipe can require a different exact maximum. */
export const PROGRAM_MAX_MEMORY_BYTES = PROGRAM_MAX_MEMORY_PAGES * WASM_PAGE_BYTES

/** Limits flag bits of a memory type: core's maximum bit and the threads proposal's shared bit. */
const MemoryLimitsFlag = { HasMaximum: 1, Shared: 2 } as const

export interface WasiBuildRecipe {
  /** Shared workspace root, used for the common sysroot cache and build subprocess. */
  readonly root: string
  /** Waffle source package containing the pinned libc builder and scanner patch. */
  readonly waffle: string
  /** Optional explicit sysroot destination override (still verified and published atomically). */
  readonly sysroot?: string
  readonly env?: Environment
  /** The pinned sysroot to use; defaults to {@link wasiTarget}. */
  readonly target?: WasiTarget
  /** Install the matching libc++ headers and both exception variants. */
  readonly cpp?: boolean
}

export interface WasiBuildOptions {
  /** Link the shared Preview 1 process and filesystem profile (`waffle-process.o`). */
  readonly profile?: boolean
  /** Use true for unthreaded Phase 1 fork-to-exec, or continuation for a prepared command. */
  readonly forkProfile?: boolean | typeof ForkProfileMode.Continuation
  /** Link Waffle's opt-in POSIX sockets object (`waffle-sockets.o`) over `runtime_net`. */
  readonly sockets?: boolean
  /**
   * Link `waffle-idle-sleep.o`, which lets a shell give up its Worker while it waits for terminal
   * input. The program must also call `fork`: verification expects the continuation fork imports.
   */
  readonly idleSleep?: boolean
  readonly locks?: boolean
  /** C++ exceptions default to enabled for C++ recipes. */
  readonly exceptions?: boolean
}

export const VerificationMode = { Shared: "shared", None: "none", Signals: "signals" } as const

export type ProfileVerification = typeof VerificationMode.Shared | typeof VerificationMode.None

export type RuntimeProcVerification = typeof VerificationMode.None | typeof VerificationMode.Signals

export type RuntimeNetVerification = typeof VerificationMode.None

export interface WasiGuestVerification {
  readonly sdk?: string
  /** Rust module prefix, for example `waffle_program_support::runtime::wasi`. */
  readonly filesystemAdapter?: string
  readonly profile?: ProfileVerification
  /**
   * The triple the guest was linked for; defaults to {@link wasiTarget}. A `wasm32-wasip1` guest
   * defines its one unshared capped memory, unless `sharedMemory: true`, in which case it imports
   * one shared capped `env.memory`, defines none, and neither imports `wasi.thread-spawn` nor
   * exports `wasi_thread_start`. A `wasm32-wasip1-threads` guest imports one shared capped
   * `env.memory`, defines none, imports `wasi.thread-spawn` and exports `wasi_thread_start`.
   */
  readonly target?: WasiTarget
  /** Exact maximum on defined private memory, in Wasm pages. Defaults to the program ceiling. */
  readonly privateMaximumPages?: number
  /** Exact maximum on imported shared memory, in Wasm pages. Defaults to the program ceiling. */
  readonly threadMaximumPages?: number
  /** Verify the non-threaded shared-memory `wasm32-wasip1` profile (imported shared `env.memory`). */
  readonly sharedMemory?: boolean
  /** Exact maximum on non-threaded imported shared memory, in Wasm pages. Defaults to the program ceiling. */
  readonly sharedMemoryMaximumPages?: number
  /**
   * Function imports, as `module.name`, that the artifact's contract needs in the final link.
   * The linker strips hooks a program never calls, so only the artifact can say which must stay.
   */
  readonly requiredImports?: readonly string[]
  /**
   * Verify the guest's `runtime_proc` imports in the final linked binary:
   * - `"none"`: no `runtime_proc` import at all and no `__waffle_abort`, so the guest still runs
   *   on a stock WASI host and `abort()` stays a trap.
   * - `"signals"`: `abort()` reaches `__waffle_abort`, which imports `runtime_proc.signal`. A
   *   Waffle command link (`waffle-process.o`) or any libc signal call
   *   resolves it. `profile: "shared"` implies this check whenever `abort` is linked.
   */
  readonly runtimeProc?: RuntimeProcVerification
  /**
   * Verify the guest's `runtime_net` imports in the final linked binary:
   * - `"none"`: no `runtime_net` import at all, so stock-WASI controls stay free of Waffle's
   *   opt-in socket surface.
   */
  readonly runtimeNet?: RuntimeNetVerification
  /**
   * Check the linked guest before preparation:
   * - `"required"`: module imports `runtime_proc.fork_{begin,restore,exit}`, uses standard
   *   exnref exception handling (tag present, zero legacy EH opcodes), keeps `__stack_pointer`
   *   as the sole mutable global with no passive data segments or table mutations, and its
   *   landing path reads nothing from a frame allocated after the snapshot.
   * - `"continuation"`: require the suspend, reserve and resume functions without Phase 1 imports.
   * - `"none"`: reject imports from either fork profile.
   */
  readonly forkProfile?: ForkProfileVerification
}

export const wasiLibcBuildInputs = ["scripts/build-wasi-libc.sh", "scripts/wasi-libc.json"] as const

export const gpuSdkBuildInputs = [
  "browser/gpu/upstream/webgpu.h",
  "browser/gpu/upstream/LICENSE",
  "browser/gpu/stream.json",
  "browser/gpu/generated/waffle_gpu_stream.h",
  "browser/gpu/generated/waffle_gpu_wire.h",
] as const

export const waylandSdkBuildInputs = [
  "tooling/program/wayland-sdk/sources.json",
  "tooling/program/wayland-sdk/build-include/config.h",
  "tooling/program/wayland-sdk/build-include/linux/input-event-codes.h",
  "tooling/program/wayland-sdk/build-include/linux/input.h",
  "tooling/program/wayland-sdk/build-include/sys/epoll.h",
  "tooling/program/wayland-sdk/ffi/arity.h",
  "tooling/program/wayland-sdk/ffi/ffi.c",
  "tooling/program/wayland-sdk/ffi/ffi.h",
  "tooling/program/wayland-sdk/xkbcommon/config.h",
] as const

/**
 * setjmp/longjmp as Wasm exceptions in the exnref encoding, the only one Waffle's rewriter
 * accepts. wasi-sdk's `-wasm-enable-sjlj` alone emits legacy exception handling, which Waffle
 * refuses at load with ENOEXEC.
 */
export const wasiSjljCompileFlags = [
  "-mllvm",
  "-wasm-enable-sjlj",
  "-mllvm",
  "-wasm-use-legacy-eh=false",
] as const

/**
 * LLVM keeps the locals of a function that calls nothing below the stack pointer, where a signal
 * handler could write over them. The dispatcher in libc steps over 240 bytes, but `alloca` and arrays
 * of variable length can take more. clang ignores `-mno-red-zone` for WebAssembly.
 */
export const STACK_COMPILE_FLAGS = ["-Xclang", "-disable-red-zone"] as const

/** The same for the code of Rust. Its prebuilt standard library needs at most 32 bytes there. */
const RUST_STACK_FLAGS = ["-C", "no-redzone=yes"] as const

/** The same backend options for code that LTO generates at link time, and libc's setjmp. */
export const wasiSjljLinkFlags = [
  "-Wl,-mllvm,-wasm-enable-sjlj",
  "-Wl,-mllvm,-wasm-use-legacy-eh=false",
  "-lsetjmp",
] as const

function recipeEnvironment(recipe: WasiBuildRecipe): Environment {
  return recipe.env ?? process.env
}

const SysrootAction = { Prepare: "--prepare", CheckLocal: "--check-local" } as const
const CPP_OPTION = "--cpp"
const PTHREAD = "-pthread"
const THREAD_MAX_MEMORY_BYTES = THREAD_DEFAULT_MEMORY_PAGES * WASM_PAGE_BYTES

function commandFlags(
  target: WasiTarget,
  exceptions: boolean,
  options: WasiBuildOptions,
  objects: readonly string[],
) {
  const threaded = target === WASI_THREADS_TARGET
  const cFlags = Array.from<string>(wasiSjljCompileFlags).concat(STACK_COMPILE_FLAGS)
  if (threaded) cFlags.push(PTHREAD)
  if (options.forkProfile === true) {
    assert.ok(!threaded, "Phase 1 fork is unsupported on the threads target")
    cFlags.push("-D_WAFFLE_FORK_PROFILE")
  }
  if (options.forkProfile === ForkProfileMode.Continuation)
    cFlags.push("-D_WAFFLE_CONTINUATION_FORK")
  assert.ok(
    !options.idleSleep || (!threaded && options.forkProfile === ForkProfileMode.Continuation),
    "Idle sleep needs the continuation fork profile on an unthreaded target",
  )
  // Keep the name section until verification. Clang otherwise runs wasm-opt from PATH.
  const cLinkFlags = objects.concat(wasiSjljLinkFlags, "--no-wasm-opt")
  // Section GC can discard the spawn import even when the archive member was extracted.
  if (threaded)
    cLinkFlags.push(PTHREAD, `-Wl,--export=__wasi_thread_spawn,--export=${WasiThreads.Start}`)
  // C callers and the Rust SDK already supply their own memory declarations.
  const memory = threaded
    ? `-Wl,--import-memory,--export-memory,--max-memory=${THREAD_MAX_MEMORY_BYTES}`
    : `-Wl,--max-memory=${PROGRAM_MAX_MEMORY_BYTES}`
  const mode = exceptions ? "-fwasm-exceptions" : "-fno-exceptions"
  const cxxLinkFlags = cLinkFlags.concat(memory, mode)
  if (exceptions) cxxLinkFlags.push("-Wl,-mllvm,-wasm-enable-eh", "-lunwind")
  return { cFlags, cLinkFlags, cxxFlags: cFlags.concat(mode), cxxLinkFlags }
}

export function wasiBuildConfiguration(recipe: WasiBuildRecipe, options: WasiBuildOptions = {}) {
  const root = resolve(recipe.root)
  const waffle = resolve(recipe.waffle)
  const env = recipeEnvironment(recipe)
  const target = recipe.target ?? wasiTarget
  const cpp = Boolean(recipe.cpp)
  const pin = readWasiLibcPin(waffle)
  const { sdk, version } = resolveWasiSdk(pin, env)
  const builder = resolve(waffle, "scripts/build-wasi-libc.sh")
  const pinPath = resolve(waffle, "scripts/wasi-libc.json")
  const identity = createHash("sha256")
    .update(sdk)
    .update(version)
    .update(readFileSync(builder))
    .update(readFileSync(pinPath))
    .update(target)
    .update(cpp ? CPP_OPTION : "")
    .digest("hex")
  const devRoot = env.WAFFLE_DEV_SYSROOT
  const configured = recipe.sysroot ?? resolve(root, ".build/wasi-libc", identity, "sysroot")
  const sysroot = devRoot ? resolve(devRoot, target) : resolve(configured)
  if (
    devRoot &&
    recipe.sysroot &&
    resolvePhysicalPath(recipe.sysroot) !== resolvePhysicalPath(sysroot)
  )
    throw new Error("cannot substitute a pinned sysroot for a development target")
  if (devRoot && !hasSysrootOutputs(sysroot, target, cpp))
    throw new Error("incomplete development sysroot " + sysroot)
  const directory = dirname(sysroot)
  const linker = resolve(sdk, "bin/clang")
  const processObject = resolve(sysroot, "lib", target, "waffle-process.o")
  const forkLibrary =
    options.forkProfile === ForkProfileMode.Continuation
      ? "waffle-continuation-fork.o"
      : "waffle-fork.o"
  const forkObject = resolve(sysroot, "lib", target, forkLibrary)
  const idleSleepObject = resolve(sysroot, "lib", target, "waffle-idle-sleep.o")
  const socketsObject = resolve(sysroot, "lib", target, "waffle-sockets.o")
  const locksObject = resolve(sysroot, "lib", target, "waffle-locks.o")
  const objects = (options.profile || options.forkProfile ? [processObject] : [])
    .concat(options.forkProfile ? [forkObject] : [])
    .concat(options.idleSleep ? [idleSleepObject] : [])
    .concat(options.sockets ? [socketsObject] : [])
    .concat(options.locks ? [locksObject] : [])
  const rustflags = [
    "-C",
    "link-self-contained=no",
    "-C",
    "linker-flavor=gcc",
    "-C",
    `linker=${linker}`,
    "-C",
    `link-arg=--target=${target}`,
    "-C",
    `link-arg=--sysroot=${sysroot}`,
    "-C",
    `link-arg=-Wl,--max-memory=${PROGRAM_MAX_MEMORY_BYTES}`,
  ]
    .concat(RUST_STACK_FLAGS)
    .concat(
      objects.flatMap((object) => [
        "-C",
        `link-arg=${object === processObject ? rustProcessLink : object}`,
      ]),
    )
    .concat(wasiSjljLinkFlags.flatMap((flag) => ["-C", `link-arg=${flag}`]))
  return {
    target,
    sdk,
    builder,
    directory,
    sysroot,
    linker,
    processObject,
    forkObject,
    idleSleepObject,
    socketsObject,
    locksObject,
    cpp,
    cxx: resolve(sdk, "bin/clang++"),
    ...commandFlags(target, options.exceptions ?? cpp, options, objects),
    rustflags,
    identity,
  }
}

function resolvePhysicalPath(target: string): string {
  let current = resolve(target)
  const trailing: string[] = []
  while (!existsSync(current)) {
    const parent = dirname(current)
    if (parent === current) break
    trailing.push(basename(current))
    current = parent
  }
  const base = existsSync(current) ? realpathSync(current) : current
  return trailing.length === 0 ? base : resolve(base, ...trailing.toReversed())
}

function isOwnedStagingName(entry: string, prefix: string): boolean {
  if (!entry.startsWith(prefix)) return false
  const suffix = entry.slice(prefix.length)
  const stem = suffix.endsWith(".lock") ? suffix.slice(0, -".lock".length) : suffix
  return /^waffle-\d+$/.test(stem)
}

function isStagingLockFree(lockPath: string): boolean {
  if (!existsSync(lockPath)) return true
  const probe = spawnSync("flock", ["-n", lockPath, "true"], { stdio: "ignore" })
  return probe.status === 0
}

function cleanStagingEntry(cacheDir: string, entry: string): void {
  if (entry.endsWith(".lock")) {
    const lockPath = resolve(cacheDir, entry)
    const dirPath = lockPath.slice(0, -".lock".length)
    if (!existsSync(dirPath) && isStagingLockFree(lockPath)) rmSync(lockPath, { force: true })
    return
  }
  const stagingPath = resolve(cacheDir, entry)
  const lockPath = `${stagingPath}.lock`
  if (!isStagingLockFree(lockPath)) return
  rmSync(stagingPath, { recursive: true, force: true })
  rmSync(lockPath, { force: true })
}

function cleanStaleStaging(cacheDir: string, prefix: string): void {
  if (!existsSync(cacheDir)) return
  for (const entry of readdirSync(cacheDir)) {
    if (!isOwnedStagingName(entry, prefix)) continue
    cleanStagingEntry(cacheDir, entry)
  }
}

function verifyAdjacentReceiptIfPresent(sysroot: string, identity: string): boolean {
  const adjacentReceipt = resolve(dirname(sysroot), "recipe.sha256")
  if (!existsSync(adjacentReceipt)) return false
  if (readFileSync(adjacentReceipt, "utf8") !== identity) {
    throw new Error(`Incomplete patched libc cache: ${sysroot}`)
  }
  return true
}

function verifyOverrideSysroot({
  sysroot,
  identity,
  target,
  cpp,
}: ReturnType<typeof wasiBuildConfiguration>): void {
  const innerReceipt = resolve(sysroot, "recipe.sha256")
  const hasInner = existsSync(innerReceipt)
  const hasAdjacent = verifyAdjacentReceiptIfPresent(sysroot, identity)
  if (!hasInner && !hasAdjacent) {
    throw new Error(`Unverified patched libc output: ${sysroot}`)
  }
  if (hasInner && readFileSync(innerReceipt, "utf8") !== identity) {
    throw new Error(`Incomplete patched libc cache: ${sysroot}`)
  }
  if (!hasSysrootOutputs(sysroot, target, cpp)) {
    throw new Error(`Incomplete patched libc cache: ${sysroot}`)
  }
}

function usesCanonicalLayout(recipe: WasiBuildRecipe): boolean {
  if (recipe.sysroot === undefined) return true
  const canonical = wasiBuildConfiguration({ ...recipe, sysroot: undefined }).sysroot
  return resolvePhysicalPath(recipe.sysroot) === resolvePhysicalPath(canonical)
}

function sysrootArgs(recipe: Pick<WasiBuildRecipe, "target" | "cpp">): string[] {
  const args = ["--target", recipe.target ?? wasiTarget]
  if (recipe.cpp) args.push(CPP_OPTION)
  return args
}

function buildIntoStaging(
  root: string,
  env: Environment,
  config: ReturnType<typeof wasiBuildConfiguration>,
  stagingLock: string,
  stagingSysroot: string,
  finalSysroot: string,
): void {
  execFileSync(
    "flock",
    [stagingLock, "bash", config.builder].concat(sysrootArgs(config), stagingSysroot),
    { cwd: root, env: { ...env, WASI_SDK_PATH: config.sdk }, stdio: "inherit" },
  )
  if (!hasSysrootOutputs(stagingSysroot, config.target, config.cpp)) {
    throw new Error(`Waffle did not produce patched WASI libc outputs: ${finalSysroot}`)
  }
}

function prepareOverrideSysroot(
  root: string,
  env: Environment,
  config: ReturnType<typeof wasiBuildConfiguration>,
): void {
  const parentDir = dirname(config.sysroot)
  const prefix = `${basename(config.sysroot)}.staging.`
  if (existsSync(config.sysroot)) {
    verifyOverrideSysroot(config)
    cleanStaleStaging(parentDir, prefix)
    return
  }
  // Reject a mismatched adjacent receipt before building, matching the warm verification contract.
  verifyAdjacentReceiptIfPresent(config.sysroot, config.identity)
  mkdirSync(parentDir, { recursive: true })
  cleanStaleStaging(parentDir, prefix)
  const stagingSysroot = resolve(parentDir, `${prefix}waffle-${process.pid}`)
  const stagingLock = `${stagingSysroot}.lock`
  try {
    buildIntoStaging(root, env, config, stagingLock, stagingSysroot, config.sysroot)
    writeFileSync(resolve(stagingSysroot, "recipe.sha256"), config.identity)
    renameSync(stagingSysroot, config.sysroot)
  } finally {
    rmSync(stagingSysroot, { recursive: true, force: true })
    rmSync(stagingLock, { force: true })
  }
}

function prepareSysroot(recipe: WasiBuildRecipe) {
  const root = resolve(recipe.root)
  const env = recipeEnvironment(recipe)
  if (env.WAFFLE_DEV_SYSROOT) {
    wasiBuildConfiguration(recipe)
    return
  }
  const canonical = usesCanonicalLayout(recipe)
  const config = wasiBuildConfiguration(canonical ? { ...recipe, sysroot: undefined } : recipe)
  if (!canonical) {
    prepareOverrideSysroot(root, env, config)
    return
  }
  const cacheDir = dirname(config.directory)
  const stagingPrefix = `${config.identity}.staging.`
  const receipt = resolve(config.directory, "recipe.sha256")
  if (existsSync(receipt)) {
    if (
      readFileSync(receipt, "utf8") !== config.identity ||
      !hasSysrootOutputs(config.sysroot, config.target, config.cpp)
    ) {
      throw new Error(`Incomplete patched libc cache: ${config.directory}`)
    }
    cleanStaleStaging(cacheDir, stagingPrefix)
    return
  }
  // An output without our success receipt is never silently accepted or deleted.
  if (existsSync(config.sysroot) || existsSync(config.directory)) {
    throw new Error(`Unverified patched libc output: ${config.sysroot}`)
  }
  mkdirSync(cacheDir, { recursive: true })
  cleanStaleStaging(cacheDir, stagingPrefix)
  const stagingDir = resolve(cacheDir, `${stagingPrefix}waffle-${process.pid}`)
  const stagingLock = `${stagingDir}.lock`
  const stagingSysroot = resolve(stagingDir, "sysroot")
  try {
    mkdirSync(stagingDir, { recursive: true })
    buildIntoStaging(root, env, config, stagingLock, stagingSysroot, config.sysroot)
    writeFileSync(resolve(stagingDir, "recipe.sha256"), config.identity)
    renameSync(stagingDir, config.directory)
  } finally {
    rmSync(stagingDir, { recursive: true, force: true })
    rmSync(stagingLock, { force: true })
  }
}

export function wasiSysrootCommand(recipe: WasiBuildRecipe): [string, string[]] {
  const root = resolve(recipe.root)
  const target = sysrootArgs(recipe)
  if (recipeEnvironment(recipe).WAFFLE_DEV_SYSROOT) {
    const config = wasiBuildConfiguration(recipe)
    return [process.execPath, [helper, SysrootAction.CheckLocal].concat(target, config.sysroot)]
  }
  if (!usesCanonicalLayout(recipe)) {
    const sysroot = resolve(recipe.sysroot!)
    const parent = dirname(sysroot)
    mkdirSync(parent, { recursive: true })
    return [
      "flock",
      [
        resolve(parent, `${basename(sysroot)}.build.lock`),
        process.execPath,
        helper,
        SysrootAction.Prepare,
      ].concat(target, [root, resolve(recipe.waffle), sysroot]),
    ]
  }
  const cache = resolve(root, ".build/wasi-libc")
  mkdirSync(cache, { recursive: true })
  // Waffle requires a fresh output. flock serializes independent Cargo callers too;
  // the kernel releases ownership on interruption, without stale lock recovery.
  return [
    "flock",
    [resolve(cache, "build.lock"), process.execPath, helper, SysrootAction.Prepare].concat(target, [
      root,
      resolve(recipe.waffle),
    ]),
  ]
}

export function wasiBuildEnvironment(
  recipe: WasiBuildRecipe,
  targetDirectory: string,
  options: WasiBuildOptions = {},
): Environment {
  const [command, args] = wasiSysrootCommand(recipe)
  execFileSync(command, args, {
    cwd: resolve(recipe.root),
    env: recipeEnvironment(recipe),
    stdio: "inherit",
  })
  return wasiCargoEnvironment(recipe, targetDirectory, options)
}

// Split from preparation so an async process-group supervisor owns the libc build
// as well as Cargo, including cancellation before Cargo starts.
export function wasiCargoEnvironment(
  recipe: WasiBuildRecipe,
  targetDirectory: string,
  options: WasiBuildOptions = {},
): Environment {
  return cargoCommandEnvironment(
    recipeEnvironment(recipe),
    resolve(recipe.root, targetDirectory),
    wasiBuildConfiguration(recipe, options),
  )
}

/** Scope the driver and C build flags to the guest even when Rust and Clang use different triples. */
export function cargoCommandEnvironment(
  env: Environment,
  targetDirectory: string,
  config: ReturnType<typeof wasiBuildConfiguration>,
  rustTarget: string = config.target,
): Environment {
  const names = cargoTargetVariables(rustTarget)
  const result: Environment = {
    ...env,
    WASI_SDK_PATH: config.sdk,
    CARGO_TARGET_DIR: targetDirectory,
    [names.linker]: config.linker,
    // This takes precedence over RUSTFLAGS and target config. Both native and
    // archived-source callers must receive exactly the same final link recipe.
    CARGO_ENCODED_RUSTFLAGS: config.rustflags.join("\x1f"),
    [names.cc]: config.linker,
    [names.cflags]: [`--target=${config.target}`, `--sysroot=${config.sysroot}`]
      .concat(config.cFlags)
      .join(" "),
  }
  if (rustTarget !== config.target) result[names.ar] = resolve(config.sdk, "bin/llvm-ar")
  delete result.RUSTFLAGS
  delete result[names.rustflags]
  return result
}

/** Cargo's and the `cc` crate's per-target variable names for a Rust target name. */
export function cargoTargetVariables(target: string) {
  const cargo = target.toUpperCase().replaceAll("-", "_")
  const cc = target.replaceAll("-", "_")
  return {
    linker: `CARGO_TARGET_${cargo}_LINKER`,
    rustflags: `CARGO_TARGET_${cargo}_RUSTFLAGS`,
    ar: `AR_${cc}`,
    cc: `CC_${cc}`,
    cflags: `CFLAGS_${cc}`,
  } as const
}

class Reader {
  offset = 0
  readonly bytes: Uint8Array
  constructor(bytes: Uint8Array) {
    this.bytes = bytes
  }
  integer() {
    let value = 0
    let shift = 0
    for (;;) {
      const byte = this.bytes[this.offset++]
      assert.ok(byte !== undefined, "truncated Wasm integer")
      value += (byte & 127) * 2 ** shift
      assert.ok(value <= 0xffff_ffff, "oversized Wasm integer")
      if (!(byte & 128)) return value
      shift += 7
      assert.ok(shift < 35, "oversized Wasm integer")
    }
  }
  slice(length: number) {
    const start = this.offset
    this.offset += length
    assert.ok(this.offset <= this.bytes.length, "truncated Wasm section")
    return this.bytes.subarray(start, this.offset)
  }
}

const customSectionDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

/** Remove only complete `name` custom sections, retaining every other encoded byte. */
export function stripWasmNames(bytes: Uint8Array): Uint8Array {
  return separateWasmNames(bytes).stripped
}

export function separateWasmNames(bytes: Uint8Array) {
  const reader = new Reader(bytes)
  const header = reader.slice(8)
  assert.ok(
    Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0).every((byte, index) => header[index] === byte),
    "expected a Wasm module header",
  )
  const retained = [bytes.subarray(0, 8)]
  let nameOffset: number | undefined
  while (reader.offset < bytes.length) {
    const start = reader.offset
    const kind = reader.slice(1)[0]
    const section = new Reader(reader.slice(reader.integer()))
    const name = kind === 0 ? section.slice(section.integer()) : undefined
    if (name && customSectionDecoder.decode(name) === "name") {
      nameOffset ??= start
      continue
    }
    retained.push(bytes.subarray(start, reader.offset))
  }
  const stripped = nameOffset === undefined ? bytes : Buffer.concat(retained)
  return { stripped, nameOffset }
}

// Resolve beside an entry of the runtime that both have, Bun as source and Node in dist, only on demand.
function runtimeRequire() {
  return createRequire(import.meta.resolve("@waffle-os/runtime/vite"))
}

let installedRuntime: PreparationRuntime | undefined

function preparingRuntime(): PreparationRuntime {
  if (installedRuntime) return installedRuntime
  const runtime = runtimeRequire()
  installedRuntime = {
    format: runtime("./memory/wasm-format.js"),
    profiles: runtime("./core/interrupt-profile.js"),
    declarations: runtime("./memory/declarations.js"),
    prepared: runtime("./interrupt/prepared.js"),
    rewriter: runtime("./interrupt/rewriter-internal.js"),
  }
  return installedRuntime
}

/** Installed runtime identity for recipe inputs and preparation cache keys. */
export function runtimeBuildInputs(options: WafflifyOptions = {}) {
  const root = runtimeRoot()
  const { version, waffleHostInterface }: Record<string, unknown> = JSON.parse(
    readFileSync(resolve(root, "package.json"), "utf8"),
  )
  assert.ok(typeof version === "string" && version.length > 0, "Missing runtime version")
  assert.ok(
    typeof waffleHostInterface === "number" &&
      Number.isSafeInteger(waffleHostInterface) &&
      waffleHostInterface > 0,
    "package.json.waffleHostInterface must be a positive safe integer",
  )
  return {
    root,
    version,
    waffleHostInterface,
    transformer: transformationProvenance(),
    ...wafflifyIdentity(preparingRuntime(), options),
  }
}

/** Absolute script path to pass to Node before the command options and guest arguments. */
export function wasiCommandPath(): string {
  return resolve(runtimeRoot(), "tooling/program/wasi-command.mjs")
}

type Signatures = ReadonlyMap<
  string,
  { readonly params: readonly number[]; readonly results: readonly number[] }
>

function guestSignatures() {
  const abi: {
    WASI_PREVIEW1_SIGNATURES: Signatures
    RUNTIME_FS_SIGNATURES: Signatures
    RUNTIME_PROC_SIGNATURES: Signatures
    RUNTIME_NET_SIGNATURES: Signatures
  } = runtimeRequire()("./core/preview1-abi.js")
  return new Map<string, Signatures>([
    [WasmImportModule.WasiPreview1, abi.WASI_PREVIEW1_SIGNATURES],
    [WasmImportModule.RuntimeFs, abi.RUNTIME_FS_SIGNATURES],
    [WasmImportModule.RuntimeProc, abi.RUNTIME_PROC_SIGNATURES],
    [WasmImportModule.RuntimeNet, abi.RUNTIME_NET_SIGNATURES],
  ])
}

let guestAbi: ReadonlyMap<string, Signatures> | undefined

/** Copy a guest ABI signature without exposing the runtime's tables or their arrays. */
export function guestImportSignature(module: string, name: string) {
  guestAbi ??= guestSignatures()
  const signature = guestAbi.get(module)?.get(name)
  if (!signature) return undefined
  return { params: signature.params.slice(), results: signature.results.slice() }
}

/** Bind a synchronous external processor to the installed runtime's receipt and profile rules. */
export function createWafflifyPreparation(
  process: (
    bytes: Uint8Array,
    profile: Parameters<ProcessProgram>[1],
    storeNotes?: number,
  ) => { readonly wasm: Uint8Array; readonly receipt: unknown },
  options: WafflifyOptions = {},
): ProgramPreparation<WafflifyProcessOperation> {
  const storeNotes = storeNotesAddress(options.storeNotes)
  const prepare: ProcessProgram = (bytes, profile) => {
    const result = process(bytes, profile, storeNotes)
    const receipt = preparingRuntime().prepared.parsePreparedReceipt(result.receipt)
    const wasm = result.wasm
    return {
      bytes:
        wasm.buffer instanceof ArrayBuffer
          ? (wasm as Uint8Array<ArrayBuffer>)
          : new Uint8Array(wasm),
      receipt,
    }
  }
  return preparationContract(preparingRuntime, prepare, { storeNotes }).wafflifyPreparation
}

/** Load the packaged Wasm compiler only when requested. */
export async function loadWafflifyPreparation(options: WafflifyOptions = {}) {
  const storeNotes = storeNotesAddress(options.storeNotes)
  const { loadWafflify }: { loadWafflify(url?: URL, notes?: number): Promise<ProcessProgram> } =
    runtimeRequire()("./interrupt/wafflify-prepare.js")
  const prepare = await loadWafflify(undefined, storeNotes)
  return preparationContract(preparingRuntime, prepare, { storeNotes }).wafflifyPreparation
}

/** The tables that a program makes larger, found as the kernel finds them. */
function growingTables(program: Uint8Array): ReadonlySet<number> {
  const kernel: { growingTables(program: Uint8Array): ReadonlySet<number> } =
    runtimeRequire()("./kernel/worker/pack.js")
  return kernel.growingTables(program)
}

/** Loads what a program's preparation is wrapped with, so that `stageProgram` also does what a page
 * would do before the program's first start and its first `fork`. */
export async function loadProgramPacking() {
  const runtime = runtimeRequire()
  const { pack, forkable }: Pick<PackingRuntime, "pack" | "forkable"> =
    runtime("./kernel/worker/pack.js")
  const { loadWafflifyCopies }: { loadWafflifyCopies(): Promise<PackingRuntime["copy"]> } = runtime(
    "./interrupt/wafflify-prepare.js",
  )
  const copy = await loadWafflifyCopies()
  return (
    preparation: ProgramPreparation<WafflifyProcessOperation>,
    options: ProgramPackOptions,
  ): ProgramPreparation<PackedProgramOperation> =>
    packedPreparation({ pack, copy, forkable }, preparation, options)
}

/** Check all staged identities and return the parsed receipt and runtime_proc instrumentation. */
export function validatePreparedProgram(
  derivation: unknown,
  finalBytes: Uint8Array,
  producerBytes?: Uint8Array,
  symbolBytes?: Uint8Array,
  expectedCommit?: string,
) {
  return validatePreparation(
    preparingRuntime,
    derivation,
    finalBytes,
    producerBytes,
    symbolBytes,
    expectedCommit,
  )
}

export interface StageProgramOptions {
  readonly optimizerExecutable?: string
  readonly optimizerTimeoutMs?: number
  /** The level `wasm-opt` runs at for this program. `ProgramOptimizationLevel.Size` when omitted. */
  readonly optimizationLevel?: ProgramOptimizationLevel
  /**
   * The most IR nodes of a function that `wasm-opt` inlines into its only caller, from 0 to 10,000,
   * which it is when omitted. Lower it when Wafflify refuses a function that `wasm-opt` made too large.
   */
  readonly oneCallerInlineMaxNodes?: number
  /** Omit generated TypeScript reference modules for JSON-only publications when false. */
  readonly emitReferences?: boolean
  /** Also publish `<name>-symbols.json` and, by default, its TypeScript reference. */
  readonly emitSymbols?: boolean
  /** A step after name stripping whose output is published instead of the stripped bytes. */
  readonly prepare?: ProgramPreparation
}

/** The files `stageProgram` publishes for `<base>.wasm` under these options, the program
 * included. The tests of the preparation and the packing check the list against what staging
 * writes. `copies` is the number of files that a packed program has for `fork`, as many as its operation's
 * `packed.copies`. Any other program has none. */
export function stagedProgramFiles(
  base: string,
  options: Pick<StageProgramOptions, "emitSymbols" | "emitReferences" | "prepare">,
  copies: number,
): readonly string[] {
  const symbols = options.emitSymbols ? [`${base}-symbols.json`] : []
  if (options.emitSymbols && options.emitReferences !== false) symbols.push(`${base}-symbols.ts`)
  const companion = stagedCompanion(options)
  const modules = [".wasm"].concat(programCopySuffixes.slice(0, copies))
  return modules
    .flatMap((suffix) => ["", ".gz", ".br"].map((encoding) => `${base}${suffix}${encoding}`))
    .concat(`${base}-program.json`, symbols, companion ? [`${base}${companion.suffix}`] : [])
}

type BytesIdentity = ReturnType<typeof programBytesIdentity>

interface SymbolsReceipt {
  readonly symbols?: {
    readonly operation: typeof programSymbolsOperation
    readonly extractorSha256: string
    readonly input: BytesIdentity
    readonly output: BytesIdentity
  }
}

function symbolsReceipt(named: BytesIdentity, sidecar?: Uint8Array): SymbolsReceipt {
  if (sidecar === undefined) return {}
  return {
    symbols: {
      operation: programSymbolsOperation,
      extractorSha256: programSymbolsExtractorSha256(),
      input: named,
      output: programBytesIdentity(sidecar),
    },
  }
}

export function stageProgram(
  source: string,
  destination: string | readonly string[],
  verification: WasiGuestVerification = {},
  producerReceipt?: string,
  options: StageProgramOptions = {},
) {
  const optimizerTimeoutMs = resolveOptimizerTimeout(options.optimizerTimeoutMs)
  const continuation = verification.forkProfile === ForkProfileMode.Continuation
  if (continuation) assert.ok(options.prepare, "Continuation fork requires Wafflify preparation")
  const destinations = typeof destination === "string" ? [destination] : destination
  for (const path of destinations) assertSeparateSource(realpathSync(source), resolve(path))
  const first = destinations[0]
  assert.ok(first, "Missing program staging destination")
  const scratch = mkdtempSync(resolve(dirname(first), ".program-stage-"))
  try {
    const candidate = resolve(scratch, "named.wasm")
    const verify = (path: string) => verifyWasiGuest(path, verification)
    const optimization = optimizeProgram(
      {
        source,
        destination: candidate,
        producerReceipt,
        level: options.optimizationLevel,
        oneCallerInlineMaxNodes: options.oneCallerInlineMaxNodes,
        memoryMaximumPages: verification.privateMaximumPages,
        growingTables,
        ...(continuation || verification.profile === VerificationMode.Shared
          ? { verifyInput: verify }
          : {}),
        verify,
      },
      {
        executable: options.optimizerExecutable,
        timeoutMs: optimizerTimeoutMs,
      },
    )
    const named = readFileSync(candidate)
    const stripped = stripWasmNames(named)
    // Names exist only in the candidate deleted below, so the sidecar is read here or never.
    const symbols = options.emitSymbols ? programSymbols(named, stripped) : undefined
    const step = options.prepare?.prepare(stripped, named)
    const bytes = step?.bytes ?? stripped
    const output = programBytesIdentity(bytes)
    const receipt = {
      operation: "optimize-and-strip-program",
      transformer: transformationProvenance(),
      ...(producerReceipt === undefined
        ? {}
        : { producerReceiptSha256: programBytesIdentity(readFileSync(producerReceipt)).sha256 }),
      input: optimization.input,
      operations: [
        optimization,
        {
          operation: "strip-wasm-name-sections",
          input: optimization.output,
          output: programBytesIdentity(stripped),
        },
        ...(step ? [step.operation] : []),
      ],
      output,
      ...symbolsReceipt(optimization.output, symbols),
    }
    const producer = producerReceipt === undefined ? undefined : readFileSync(producerReceipt)
    if (continuation) {
      // A caller-supplied preparation step cannot attest its own continuation support.
      const validated = validatePreparedProgram(receipt, bytes, producer, symbols)
      assert.equal(
        validated.receipt.fork,
        ForkProfileMode.Continuation,
        "Expected continuation fork receipt",
      )
      if (verification.target === WASI_THREADS_TARGET)
        assert.equal(
          validated.receipt.profile,
          preparingRuntime().profiles.InterruptProfile.Supervised,
        )
    } else {
      validateProgramDerivation(receipt, bytes, producer, symbols, options.prepare)
    }
    const outputs = {
      ...compressedProgramOutputs(bytes),
      symbols,
      emitReferences: options.emitReferences !== false,
      companion: step && companionOutput(options, step.operation),
      files: step?.files ?? [],
    }
    const namedDirectory = process.env.WAFFLE_NAMED_PROGRAMS_DIR
    if (namedDirectory) {
      const filename = `${basename(first, ".wasm")}-named.wasm`
      writeFileSync(resolve(namedDirectory, filename), named, { flag: "wx" })
    }
    for (const path of destinations) publishProgram(path, outputs, receipt)
    return receipt
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

function compressedProgramOutputs(bytes: Uint8Array) {
  const gzip = gzipSync(bytes, { level: 9 })
  const brotli = brotliCompressSync(bytes, {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
  })
  assert.ok(gunzipSync(gzip).equals(bytes), "Gzip program readback differs from final bytes")
  assert.ok(
    brotliDecompressSync(brotli).equals(bytes),
    "Brotli program readback differs from final bytes",
  )
  return { bytes, gzip, brotli }
}

/** Write or remove the sidecar pair, so a program that stops opting in leaves none behind. */
function publishSymbols(
  scratch: string,
  destination: string,
  emitReferences: boolean,
  symbols?: Uint8Array,
) {
  const base = basename(destination, ".wasm")
  const sidecar = resolve(dirname(destination), `${base}-symbols.json`)
  const reference = resolve(dirname(destination), `${base}-symbols.ts`)
  if (symbols === undefined) {
    rmSync(reference, { force: true })
    rmSync(sidecar, { force: true })
    return
  }
  const staged = resolve(scratch, "program-symbols.json")
  const module = resolve(scratch, "program-symbols.ts")
  writeFileSync(staged, symbols)
  if (emitReferences)
    writeFileSync(module, programSymbolsReference(base, programBytesIdentity(symbols)))
  renameSync(staged, sidecar)
  if (emitReferences) renameSync(module, reference)
  else rmSync(reference, { force: true })
}

interface CompanionOutput {
  readonly suffix: string
  readonly render: (base: string) => string
}

function stagedCompanion(options: StageProgramOptions) {
  const companion = options.prepare?.companion
  if (options.emitReferences === false && companion?.suffix === preparedModuleSuffix)
    return undefined
  return companion
}

function companionOutput(
  options: StageProgramOptions,
  operation: ProgramStepOperation,
): CompanionOutput | undefined {
  const companion = stagedCompanion(options)
  if (!companion) return undefined
  return { suffix: companion.suffix, render: (base) => companion.render(base, operation) }
}

/** Writes the step's companion beside the program, named after it. */
function publishCompanion(scratch: string, destination: string, companion?: CompanionOutput) {
  if (!companion) return
  const base = basename(destination, ".wasm")
  const staged = resolve(scratch, "program-companion")
  writeFileSync(staged, companion.render(base))
  renameSync(staged, resolve(dirname(destination), `${base}${companion.suffix}`))
}

/** Writes the step's modules, and removes those of an earlier program that had more of them. */
function publishFiles(scratch: string, destination: string, files: readonly ProgramStepFile[]) {
  const base = resolve(dirname(destination), basename(destination, ".wasm"))
  const published = new Set(files.map(({ suffix }) => suffix))
  for (const suffix of programCopySuffixes)
    if (!published.has(suffix))
      for (const encoding of ["", ".gz", ".br"])
        rmSync(`${base}${suffix}${encoding}`, { force: true })
  for (const { suffix, bytes } of files) publishModule(scratch, `${base}${suffix}`, bytes)
}

function publishModule(scratch: string, path: string, source: Uint8Array) {
  const { bytes, gzip, brotli } = compressedProgramOutputs(source)
  const staged = resolve(scratch, "module.wasm")
  for (const [encoding, content] of [
    ["", bytes],
    [".gz", gzip],
    [".br", brotli],
  ] as const) {
    writeFileSync(staged, content)
    renameSync(staged, `${path}${encoding}`)
  }
}

function publishProgram(
  destination: string,
  outputs: ReturnType<typeof compressedProgramOutputs> & {
    symbols?: Uint8Array
    emitReferences: boolean
    companion?: CompanionOutput
    files: readonly ProgramStepFile[]
  },
  receipt: unknown,
) {
  const scratch = mkdtempSync(resolve(dirname(destination), ".program-publish-"))
  try {
    const binary = resolve(scratch, "program.wasm")
    const gzip = resolve(scratch, "program.wasm.gz")
    const brotli = resolve(scratch, "program.wasm.br")
    const metadata = resolve(scratch, "program.json")
    writeFileSync(binary, outputs.bytes)
    writeFileSync(gzip, outputs.gzip)
    writeFileSync(brotli, outputs.brotli)
    writeFileSync(metadata, JSON.stringify(receipt, null, 2) + "\n")
    publishSymbols(scratch, destination, outputs.emitReferences, outputs.symbols)
    publishCompanion(scratch, destination, outputs.companion)
    publishFiles(scratch, destination, outputs.files)
    if (!outputs.emitReferences)
      rmSync(
        resolve(dirname(destination), `${basename(destination, ".wasm")}${preparedModuleSuffix}`),
        { force: true },
      )
    renameSync(
      metadata,
      resolve(dirname(destination), `${basename(destination, ".wasm")}-program.json`),
    )
    renameSync(gzip, `${destination}.gz`)
    renameSync(brotli, `${destination}.br`)
    renameSync(binary, destination)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

function readFunctionNameSubsection(data: Reader, names: Map<string, number>) {
  const count = data.integer()
  for (let index = 0; index < count; index++) {
    const functionIndex = data.integer()
    names.set(new TextDecoder().decode(data.slice(data.integer())), functionIndex)
  }
}

function readNameSection(section: ArrayBuffer, names: Map<string, number>) {
  const reader = new Reader(new Uint8Array(section))
  while (reader.offset < reader.bytes.length) {
    const kind = reader.integer()
    const data = new Reader(reader.slice(reader.integer()))
    if (kind !== 1) continue
    readFunctionNameSubsection(data, names)
  }
}

export function functionNames(module: WebAssembly.Module): Map<string, number> {
  const names = new Map<string, number>()
  for (const section of WebAssembly.Module.customSections(module, "name")) {
    readNameSection(section, names)
  }
  return names
}

// Inspect final guest code, not just imports or compiler command lines. The stock
// scanner imports fdstat too, but never calls it from preopen discovery.
function verifyPatchedScanner(path: string, disassemble: Disassemble, names: Map<string, number>) {
  const scanner = "__wasilibc_populate_preopens"
  const disassembly = disassemble(scanner)
  for (const syscall of ["__wasi_fd_prestat_get", "__wasi_fd_fdstat_get"]) {
    const index = names.get(syscall)
    assert.notEqual(index, undefined, `${path}: missing ${syscall}`)
    assert.match(
      disassembly,
      new RegExp(`\\bcall\\s+${index}(?:\\s|$)`),
      `${path}: libc scanner does not call ${syscall}; stock libc may have been linked`,
    )
  }
}

function verifyMissingScanner(
  path: string,
  module: WebAssembly.Module,
  names: Map<string, number>,
  filesystemAdapter?: string,
) {
  // Deadstripping is permitted only when path/prestat imports are absent or
  // provably belong to the explicitly named adapter, never to hidden stock libc.
  const functions = WebAssembly.Module.imports(module).filter((entry) => entry.kind === "function")
  for (let index = 0; index < functions.length; index++) {
    const entry = functions[index]
    assert.ok(entry !== undefined, "truncated Wasm import index")
    if (entry.module !== WasmImportModule.WasiPreview1 || !/^(fd_prestat_|path_)/.test(entry.name))
      continue
    const symbol = filesystemAdapter ? `${filesystemAdapter}::${entry.name}` : undefined
    assert.equal(
      symbol ? names.get(symbol) : undefined,
      index,
      `${path}: filesystem imports remain but libc scanner is missing`,
    )
  }
}

interface MemoryLimits {
  readonly flags: number
  readonly initial: number
  readonly maximum: number | undefined
}

function readLimits(reader: Reader): MemoryLimits {
  const flags = reader.integer()
  const initial = reader.integer()
  const maximum = flags & MemoryLimitsFlag.HasMaximum ? reader.integer() : undefined
  return { flags, initial, maximum }
}

/** A program must not count on a larger maximum than the runtime gives it. */
function verifyAdmittedMaximum(path: string, memory: MemoryLimits) {
  assert.equal(
    admittedMaximumPages(memory.initial, memory.maximum ?? 0),
    memory.maximum,
    `${path}: the runtime gives at most ${PROGRAM_MAX_MEMORY_PAGES} of the ${memory.maximum} pages it declares, unless its initial memory is larger than that (docs/shared-memory.md)`,
  )
}

/** Skip one import descriptor; return its limits when it imports a memory. */
function readImportDescriptor(reader: Reader): MemoryLimits | undefined {
  const kind = reader.integer()
  if (kind === WasmImportKind.Memory) return readLimits(reader)
  if (kind === WasmImportKind.Table) {
    skipValueType(reader)
    readLimits(reader)
    return undefined
  }
  if (kind === WasmImportKind.Global) skipValueType(reader)
  else reader.integer() // Function type or tag attribute.
  if (kind !== WasmImportKind.Function) reader.integer() // Global mutability or tag type.
  return undefined
}

function skipValueType(reader: Reader) {
  const type = reader.integer()
  if (type === WasmValType.Ref || type === WasmValType.RefNull) reader.integer() // What it refers to.
}

function importedMemoryLimits(section: Reader): MemoryLimits[] {
  const memories: MemoryLimits[] = []
  const count = section.integer()
  for (let index = 0; index < count; index++) {
    section.slice(section.integer()) // Module name.
    section.slice(section.integer()) // Field name.
    const limits = readImportDescriptor(section)
    if (limits) memories.push(limits)
  }
  return memories
}

function definedMemoryLimits(section: Reader): MemoryLimits[] {
  return Array.from({ length: section.integer() }, () => readLimits(section))
}

function memoryLimits(bytes: Uint8Array) {
  const reader = new Reader(bytes)
  reader.slice(8) // Magic/version were already validated by WebAssembly.Module.
  let imported: MemoryLimits[] = []
  let defined: MemoryLimits[] = []
  while (reader.offset < bytes.length) {
    const kind = reader.integer()
    const section = new Reader(reader.slice(reader.integer()))
    if (kind === WasmSection.Import) imported = importedMemoryLimits(section)
    if (kind === WasmSection.Memory) defined = definedMemoryLimits(section)
  }
  return { imported, defined }
}

function verifyCappedMemory(path: string, bytes: Uint8Array, maximum: number) {
  const { imported, defined } = memoryLimits(bytes)
  // Guests own their only memory; a host-provided memory escapes the cap checked here.
  assert.equal(imported.length, 0, `${path}: guest memory must not be imported`)
  const [memory] = defined
  assert.ok(memory, `${path}: no capped guest memory found`)
  assert.equal(defined.length, 1, `${path}: expected one guest memory`)
  assert.equal(
    memory.flags,
    MemoryLimitsFlag.HasMaximum,
    `${path}: guest memory must declare an unshared maximum`,
  )
  assert.equal(memory.maximum, maximum, `${path}: guest memory cap changed`)
}

/** The wasi-threads shape the default launcher admits, with the program memory cap. */
function verifyThreadedMemory(
  path: string,
  bytes: Uint8Array,
  module: WebAssembly.Module,
  maximum: number,
) {
  const { imported, defined } = memoryLimits(bytes)
  assert.equal(defined.length, 0, `${path}: threaded guest must not define a memory`)
  const memories = WebAssembly.Module.imports(module).filter(
    (entry) => entry.kind === WasmJsKind.Memory,
  )
  assert.deepEqual(
    memories.map((entry) => `${entry.module}.${entry.name}`),
    [`${WasmImportModule.Env}.${WASM_MEMORY_NAME}`],
    `${path}: threaded guest must import one env.memory`,
  )
  const [memory] = imported
  assert.ok(memory, `${path}: threaded guest must import one env.memory`)
  assert.equal(
    memory.flags,
    MemoryLimitsFlag.HasMaximum | MemoryLimitsFlag.Shared,
    `${path}: threaded guest memory must be shared with a maximum`,
  )
  assert.equal(memory.maximum, maximum, `${path}: guest memory cap changed`)
  verifyAdmittedMaximum(path, memory)
  assert.ok(
    WebAssembly.Module.imports(module).some(
      (entry) => entry.module === WasiThreads.Module && entry.name === WasiThreads.Spawn,
    ),
    `${path}: threaded guest must import ${WasiThreads.Module}.${WasiThreads.Spawn}`,
  )
  assert.ok(
    WebAssembly.Module.exports(module).some(
      (entry) => entry.kind === WasmJsKind.Function && entry.name === WasiThreads.Start,
    ),
    `${path}: threaded guest must export ${WasiThreads.Start}`,
  )
}

/** The non-threaded shared-memory shape: one imported shared `env.memory`, no thread imports/exports. */
function verifySharedMemory(
  path: string,
  bytes: Uint8Array,
  module: WebAssembly.Module,
  maximum: number,
) {
  const { imported, defined } = memoryLimits(bytes)
  assert.equal(defined.length, 0, `${path}: shared-memory guest must not define a memory`)
  const memories = WebAssembly.Module.imports(module).filter(
    (entry) => entry.kind === WasmJsKind.Memory,
  )
  assert.deepEqual(
    memories.map((entry) => `${entry.module}.${entry.name}`),
    [`${WasmImportModule.Env}.${WASM_MEMORY_NAME}`],
    `${path}: shared-memory guest must import one env.memory`,
  )
  const [memory] = imported
  assert.ok(memory, `${path}: shared-memory guest must import one env.memory`)
  assert.equal(
    memory.flags,
    MemoryLimitsFlag.HasMaximum | MemoryLimitsFlag.Shared,
    `${path}: shared-memory guest memory must be shared with a maximum`,
  )
  assert.equal(memory.maximum, maximum, `${path}: guest memory cap changed`)
  verifyAdmittedMaximum(path, memory)
  assert.ok(
    !WebAssembly.Module.imports(module).some(
      (entry) => entry.module === WasiThreads.Module && entry.name === WasiThreads.Spawn,
    ),
    `${path}: non-threaded shared-memory guest must not import ${WasiThreads.Module}.${WasiThreads.Spawn}`,
  )
  assert.ok(
    !WebAssembly.Module.exports(module).some(
      (entry) => entry.kind === WasmJsKind.Function && entry.name === WasiThreads.Start,
    ),
    `${path}: non-threaded shared-memory guest must not export ${WasiThreads.Start}`,
  )
}

function verifyProgramMemory(
  path: string,
  bytes: Uint8Array,
  module: WebAssembly.Module,
  options: WasiGuestVerification,
) {
  const shared = options.sharedMemory === true || options.sharedMemoryMaximumPages !== undefined
  if (options.target === WASI_THREADS_TARGET || shared)
    assert.equal(
      options.privateMaximumPages,
      undefined,
      "privateMaximumPages requires private memory",
    )
  if (options.target === WASI_THREADS_TARGET) {
    assert.ok(!shared, "sharedMemory options apply only to non-threaded wasm32-wasip1 guests")
    const maximum = options.threadMaximumPages ?? PROGRAM_MAX_MEMORY_PAGES
    assert.ok(
      Number.isSafeInteger(maximum) && maximum > 0 && maximum <= SHARED_MEMORY_MAX_PAGES,
      `${path}: invalid threaded cap ${maximum}`,
    )
    verifyThreadedMemory(path, bytes, module, maximum)
    return `shared ${(maximum * WASM_PAGE_BYTES) / (1024 * 1024)} MiB cap`
  }
  assert.equal(
    options.threadMaximumPages,
    undefined,
    "threadMaximumPages requires a threads target",
  )
  if (shared) {
    const maximum = options.sharedMemoryMaximumPages ?? PROGRAM_MAX_MEMORY_PAGES
    assert.ok(
      Number.isSafeInteger(maximum) && maximum > 0 && maximum <= SHARED_MEMORY_MAX_PAGES,
      `${path}: invalid shared-memory cap ${maximum}`,
    )
    verifySharedMemory(path, bytes, module, maximum)
    return `shared ${(maximum * WASM_PAGE_BYTES) / (1024 * 1024)} MiB cap`
  }
  const maximum = options.privateMaximumPages ?? PROGRAM_MAX_MEMORY_PAGES
  assert.ok(
    Number.isSafeInteger(maximum) && maximum > 0 && maximum <= 2 ** 32 / WASM_PAGE_BYTES,
    `${path}: invalid private memory cap ${maximum}`,
  )
  verifyCappedMemory(path, bytes, maximum)
  return `${(maximum * WASM_PAGE_BYTES) / (1024 * 1024)} MiB cap`
}

// Source tools live in tools/, packaged tools in [dist/]tooling/program/.
function runtimeRoot(): string {
  const directory = dirname(helper)
  const root =
    basename(directory) === "tools"
      ? resolve(directory, "../packages/waffle")
      : resolve(directory, "../..")
  return basename(root) === "dist" ? dirname(root) : root
}

function verificationSdk(): string {
  return resolveWasiSdk(readWasiLibcPin(runtimeRoot())).sdk
}

type Disassemble = (symbol: string) => string

function guestDisassembler(path: string, sdk?: string): Disassemble {
  return (symbol) => {
    sdk ??= verificationSdk()
    const tool = resolve(sdk, "bin/llvm-objdump")
    try {
      return execFileSync(tool, [`--disassemble-symbols=${symbol}`, path], {
        encoding: "utf8",
        timeout: 60_000,
      })
    } catch (cause) {
      throw new Error(
        `Cannot disassemble ${symbol} in ${path} with ${tool}. Check WASI_SDK_PATH.`,
        { cause },
      )
    }
  }
}

/** The hook that a program has when the kernel keeps its working directory. */
export const GETCWD_IMPORT = "getcwd"

/**
 * The `runtime_fs` imports of Waffle's libc profile. Only `waffle-process.o` defines the hooks
 * that import them, so a stock link imports none (docs/wasi-libc.md).
 */
export const waffleLibcProfileImports: ReadonlySet<string> = new Set([
  "umask",
  "path_open_mode",
  "path_create_directory_mode",
  "nprocessors",
  "uname_release",
  "path_mkfifo",
  "path_truncate",
  "fd_filestat_ext",
  "path_filestat_ext",
  "path_access",
  "fd_filestat_set_mode",
  "path_filestat_set_mode",
  "chdir",
  "fchdir",
  CWD_ROUTE_IMPORT,
  GETCWD_IMPORT,
  "memfd_create",
  "fd_get_seals",
  "fd_add_seals",
  "mmap_shared",
  "sem_attach",
  "sem_detach",
  "sem_wait",
  "sem_post",
  "sem_getvalue",
  "sync",
  "path_statfs",
  "fd_statfs",
  "sysinfo",
])

const retiredRuntimeFsImports: ReadonlySet<string> = new Set([
  "fd_filestat_get_ext",
  "path_filestat_get_ext",
])

export function assertNoRetiredRuntimeFsImports(path: string, module: WebAssembly.Module) {
  for (const entry of WebAssembly.Module.imports(module)) {
    assert.ok(
      entry.module !== WasmImportModule.RuntimeFs || !retiredRuntimeFsImports.has(entry.name),
      `${path}: guest imports retired runtime_fs.${entry.name}; rebuild against the 96-byte length-checked filestat ABI`,
    )
  }
}

function verifyNoLibcProfileImports(path: string, module: WebAssembly.Module) {
  for (const entry of WebAssembly.Module.imports(module)) {
    assert.ok(
      entry.module !== WasmImportModule.RuntimeFs || !waffleLibcProfileImports.has(entry.name),
      `${path}: standalone stock-WASI or reactor guest must not import runtime_fs.${entry.name}; only waffle-process.o links Waffle's libc profile`,
    )
  }
}

function verifyRuntimeNet(path: string, module: WebAssembly.Module, mode?: RuntimeNetVerification) {
  if (mode === undefined) return
  for (const entry of WebAssembly.Module.imports(module)) {
    assert.ok(
      entry.module !== WasmImportModule.RuntimeNet,
      `${path}: stock guest must not import runtime_net.${entry.name}; only waffle-sockets.o links Waffle's socket surface`,
    )
  }
}

function verifyRequiredImports(
  path: string,
  imports: readonly WebAssembly.ModuleImportDescriptor[],
  required: readonly string[] = [],
) {
  const present = new Set(
    imports
      .filter((entry) => entry.kind === "function")
      .map((entry) => `${entry.module}.${entry.name}`),
  )
  for (const name of required)
    assert.ok(present.has(name), `${path}: missing required import ${name}`)
}

function verifyProfile(
  path: string,
  bytes: Uint8Array,
  module: WebAssembly.Module,
  names: Map<string, number>,
  disassemble: Disassemble,
  mode?: ProfileVerification,
) {
  const imports = WebAssembly.Module.imports(module)
  assert.ok(
    !imports.some((entry) => entry.module === WasmImportModule.RuntimeProc && entry.name === "cwd"),
    path + ": retired process cwd import",
  )
  const routes = imports.filter(
    (entry) => entry.module === WasmImportModule.RuntimeFs && entry.name === CWD_ROUTE_IMPORT,
  )
  assert.ok(
    routes.length <= 1 && routes.every((entry) => entry.kind === WasmJsKind.Function),
    path + ": invalid cwd_route",
  )
  if (mode === VerificationMode.None) return verifyNoLibcProfileImports(path, module)
  if (routes.length) verifyRouteType(path, bytes)
  if (mode !== VerificationMode.Shared) return
  verifyRequiredImports(path, imports, kernelPathImports(names, disassemble))
}

/**
 * What a program with these functions of libc imports when it is linked with `waffle-process.o`.
 * Without that object its `chdir` and its paths would stay inside libc.
 */
function kernelPathImports(names: Map<string, number>, disassemble: Disassemble): string[] {
  const required = ["chdir", "fchdir"].filter((name) => names.has(name))
  if (names.has("__wasilibc_absolutize") || resolvesPathsInLibc(names, disassemble))
    required.push(GETCWD_IMPORT)
  return required.map((name) => `${WasmImportModule.RuntimeFs}.${name}`)
}

/** The version that `waffle-process.o` brings calls nothing. The other one searches the preopens. */
function resolvesPathsInLibc(names: Map<string, number>, disassemble: Disassemble): boolean {
  const resolver = "__wasilibc_resolve_paths"
  if (!names.has(resolver)) return false
  const code = disassemble(resolver)
  return !code.includes(`<${resolver}>:`) || /\scall(_indirect)?\s/.test(code)
}

/** The one `runtime_proc` import `__waffle_abort` needs: RAISE, then ABORT. */
const abortSignalImport = "signal"

function runtimeProcImports(module: WebAssembly.Module): string[] {
  return WebAssembly.Module.imports(module)
    .filter((entry) => entry.module === WasmImportModule.RuntimeProc)
    .map((entry) => entry.name)
}

function verifyRuntimeProc(
  path: string,
  module: WebAssembly.Module,
  names: Map<string, number>,
  mode?: RuntimeProcVerification,
) {
  if (mode === undefined) return
  const imported = runtimeProcImports(module)
  if (mode === VerificationMode.None) {
    assert.deepEqual(imported, [], `${path}: stock guest must not import runtime_proc`)
    assert.ok(
      !names.has("__waffle_abort"),
      `${path}: stock guest must not link __waffle_abort; abort must stay a trap`,
    )
    return
  }
  assert.ok(
    imported.includes(abortSignalImport),
    `${path}: signal guest is missing runtime_proc.${abortSignalImport}`,
  )
  assert.ok(
    names.has("__waffle_abort"),
    `${path}: signal guest did not resolve abort's __waffle_abort hook`,
  )
}

export function verifyStandaloneWasiModule(path: string) {
  const module = new WebAssembly.Module(readFileSync(path))
  assertNoRetiredRuntimeFsImports(path, module)
  verifyNoLibcProfileImports(path, module)
  verifyRuntimeNet(path, module, VerificationMode.None)
  verifyRuntimeProc(path, module, functionNames(module), VerificationMode.None)
}

export function verifyWasiGuest(path: string, options: WasiGuestVerification = {}) {
  const disassemble = guestDisassembler(path, options.sdk)
  const bytes = readFileSync(path)
  const module = new WebAssembly.Module(bytes)
  assertNoRetiredRuntimeFsImports(path, module)
  const imports = WebAssembly.Module.imports(module)
  const memory = verifyProgramMemory(path, bytes, module, options)
  verifyCommandTables(bytes, module)
  const names = functionNames(module)
  // close() keeps libc's weak no-op __wasilibc_populate_preopens when nothing links the real
  // scanner. Every real scanner imports fd_prestat_get, so without it no code scans.
  const hasScanner =
    names.has("__wasilibc_populate_preopens") &&
    imports.some(
      (entry) => entry.module === WasmImportModule.WasiPreview1 && entry.name === "fd_prestat_get",
    )
  if (hasScanner) verifyPatchedScanner(path, disassemble, names)
  // With the shared profile the kernel resolves paths, so a program needs no scanner for them.
  // Without names nothing shows that it has the profile.
  else if (options.profile !== VerificationMode.Shared || names.size === 0)
    verifyMissingScanner(path, module, names, options.filesystemAdapter)
  verifyProfile(path, bytes, module, names, disassemble, options.profile)
  verifyRequiredImports(path, imports, options.requiredImports)
  // A Waffle command link resolves abort's SIGABRT hook whenever abort is linked.
  const commandAbort = options.profile === VerificationMode.Shared && names.has("abort")
  const runtimeProc = options.runtimeProc ?? (commandAbort ? VerificationMode.Signals : undefined)
  verifyRuntimeProc(path, module, names, runtimeProc)
  verifyRuntimeNet(path, module, options.runtimeNet)
  verifyForkProfile(path, bytes, imports, options.forkProfile)
  process.stdout.write(
    `Verified ${hasScanner ? "patched preopen scanner" : "no retained libc filesystem code"} and ${memory}: ${path}\n`,
  )
}

function cli(args: string[]) {
  const action = args[0]
  if (action === SysrootAction.CheckLocal || action === SysrootAction.Prepare) {
    const { target, cpp, positionals } = parseSysrootArgs(args.slice(1))
    if (action === SysrootAction.CheckLocal) {
      const [path] = positionals
      assert.ok(
        positionals.length === 1 && path && hasSysrootOutputs(path, target, cpp),
        "missing development sysroot",
      )
      return
    }
    const [root, waffle, sysroot, extra] = positionals
    assert.ok(root && waffle && extra === undefined, "Internal sysroot builder arguments missing")
    prepareSysroot({ root, waffle, sysroot, target, cpp })
    return
  }
  assert.ok(args.length > 0, "Pass final Wasm guest paths to inspect")
  const adapter = process.env.WASI_FILESYSTEM_ADAPTER
  const options = adapter ? { filesystemAdapter: adapter } : {}
  for (const path of args) verifyWasiGuest(resolve(path), options)
}

// Node resolves links in `import.meta.url` but not in `process.argv[1]`, and installers link packages.
if (process.argv[1] && realpathSync(process.argv[1]) === helper) cli(process.argv.slice(2))
