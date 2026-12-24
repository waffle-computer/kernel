import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  accessSync,
  constants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { basename, delimiter, dirname, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { pathToFileURL } from "node:url"
import { releaseDownload } from "./ci-release-download.ts"
import { readDeterministicTarGzEntries, readUpstreamTarGzFile } from "./tar-gz.ts"

/** The sysroot targets one Waffle wasi-libc tag publishes, built from the same tree. */
export const WASI_TARGETS = ["wasm32-wasip1", "wasm32-wasip1-threads"] as const
export type WasiTarget = (typeof WASI_TARGETS)[number]
export const DEFAULT_WASI_TARGET: WasiTarget = "wasm32-wasip1"
/** The threads triple: one imported shared memory and the wasi-threads ABI. */
export const WASI_THREADS_TARGET: WasiTarget = "wasm32-wasip1-threads"

export function isWasiTarget(value: string): value is WasiTarget {
  return (WASI_TARGETS as readonly string[]).includes(value)
}

export function parseWasiTarget(value: string): WasiTarget {
  if (!isWasiTarget(value))
    throw new Error(
      `Unsupported WASI sysroot target: ${value} (expected ${WASI_TARGETS.join(", ")})`,
    )
  return value
}

/** One archive the pinned tag publishes. */
interface WasiLibcAsset {
  readonly asset: string
  readonly sha256: string
  readonly url: string
}

/** One published sysroot archive of the pinned tag. */
export interface WasiSysrootAsset extends WasiLibcAsset {
  readonly target: WasiTarget
}

export interface WasiLibcPin {
  readonly repository: string
  readonly upstreamRevision: string
  readonly wasiSdkVersion: string
  readonly wasiSdkBuildVersion: string
  readonly wasiSdkLibcRevision: string
  readonly tag: string
  readonly commit: string
  readonly llvmRevision: string
  readonly cxxSysroots: Readonly<Record<WasiTarget, WasiSysrootAsset>>
  readonly sysroots: Readonly<Record<WasiTarget, WasiSysrootAsset>>
  readonly sourceAsset: string
  readonly sourceSha256: string
  readonly sourceUrl: string
}

/**
 * Single authoritative required sysroot output list for one target, shared across producer
 * verification (`sysroot/share/<target>/sysroot-outputs.txt`), cold install, warm receipt
 * validation, and Python prerequisites. Both targets publish the same files under their triple.
 */
export function wasiSysrootOutputs(target: WasiTarget = DEFAULT_WASI_TARGET): readonly string[] {
  return [
    `include/${target}/stdio.h`,
    `lib/${target}/crt1-command.o`,
    `lib/${target}/crt1-reactor.o`,
    `lib/${target}/crt1.o`,
    `lib/${target}/libc.a`,
    `lib/${target}/libsetjmp.a`,
    `lib/${target}/libwasi-emulated-getpid.a`,
    `lib/${target}/libwasi-emulated-mman.a`,
    `lib/${target}/libwasi-emulated-process-clocks.a`,
    `lib/${target}/libwasi-emulated-signal.a`,
    `lib/${target}/waffle-continuation-fork.o`,
    `lib/${target}/waffle-fork.o`,
    `lib/${target}/waffle-idle-sleep.o`,
    `lib/${target}/waffle-locks.o`,
    `lib/${target}/waffle-main-envp.o`,
    `lib/${target}/waffle-process.o`,
    `lib/${target}/waffle-sockets.o`,
  ]
}

const SHA256_HEX = /^[a-f0-9]{64}$/
const COMMIT_HEX = /^[a-f0-9]{40}$/
const SHORT_HEX = /^[a-f0-9]{12}$/
const REPO_SLUG = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/
const SDK_BUILD = /^\d+\.\d+\+m$/
const SIMPLE_TOKEN = /^[A-Za-z0-9._-]+$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function requiredString(
  obj: Record<string, unknown>,
  field: string,
  pattern: RegExp,
  label: string,
): string {
  const value = obj[field]
  assert.equal(typeof value, "string", `${label}: ${field} must be a string`)
  assert.match(value as string, pattern, `${label}: invalid ${field}: ${value}`)
  return value as string
}

function parseSysrootAssets(
  value: unknown,
  base: string,
  label: string,
  field: "sysroots" | "cxxSysroots",
): Readonly<Record<WasiTarget, WasiSysrootAsset>> {
  assert.ok(isRecord(value), `${label}: ${field} must be an object`)
  assert.deepEqual(
    Object.keys(value).toSorted(),
    Array.from(WASI_TARGETS).toSorted(),
    `${label}: ${field} must name exactly ${WASI_TARGETS.join(", ")}`,
  )
  const entry = (target: WasiTarget): WasiSysrootAsset => {
    const raw = value[target]
    const where = `${label}: ${field}.${target}`
    assert.ok(isRecord(raw), `${where} must be an object`)
    const asset = requiredString(raw, "asset", SIMPLE_TOKEN, where)
    const sha256 = requiredString(raw, "sha256", SHA256_HEX, where)
    return { target, asset, sha256, url: `${base}/${asset}` }
  }
  return {
    "wasm32-wasip1": entry("wasm32-wasip1"),
    "wasm32-wasip1-threads": entry("wasm32-wasip1-threads"),
  }
}

export function parseWasiLibcPin(
  raw: Uint8Array | string,
  label = "scripts/wasi-libc.json",
): WasiLibcPin {
  const text = typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8")
  const parsed: unknown = JSON.parse(text)
  assert.ok(isRecord(parsed), `${label}: expected JSON object`)
  const repository = requiredString(parsed, "repository", REPO_SLUG, label)
  const upstreamRevision = requiredString(parsed, "upstreamRevision", COMMIT_HEX, label)
  const wasiSdkVersion = requiredString(parsed, "wasiSdkVersion", SIMPLE_TOKEN, label)
  const wasiSdkBuildVersion = requiredString(parsed, "wasiSdkBuildVersion", SDK_BUILD, label)
  assert.equal(wasiSdkBuildVersion, `${wasiSdkVersion}+m`, `${label}: mismatched SDK build`)
  const wasiSdkLibcRevision = requiredString(parsed, "wasiSdkLibcRevision", SHORT_HEX, label)
  const tag = requiredString(parsed, "tag", SIMPLE_TOKEN, label)
  const commit = requiredString(parsed, "commit", COMMIT_HEX, label)
  const sourceAsset = requiredString(parsed, "sourceAsset", SIMPLE_TOKEN, label)
  const sourceSha256 = requiredString(parsed, "sourceSha256", SHA256_HEX, label)
  assert.ok(
    upstreamRevision.startsWith(wasiSdkLibcRevision),
    `${label}: upstreamRevision does not match wasiSdkLibcRevision`,
  )
  const base = `https://github.com/${repository}/releases/download/${tag}`
  return {
    repository,
    upstreamRevision,
    wasiSdkVersion,
    wasiSdkBuildVersion,
    wasiSdkLibcRevision,
    tag,
    commit,
    llvmRevision: requiredString(parsed, "llvmRevision", COMMIT_HEX, label),
    sysroots: parseSysrootAssets(parsed.sysroots, base, label, "sysroots"),
    cxxSysroots: parseSysrootAssets(parsed.cxxSysroots, base, label, "cxxSysroots"),
    sourceAsset,
    sourceSha256,
    sourceUrl: `${base}/${sourceAsset}`,
  }
}

export function readWasiLibcPin(waffleRoot: string): WasiLibcPin {
  const pinPath = resolve(waffleRoot, "scripts/wasi-libc.json")
  return parseWasiLibcPin(readFileSync(pinPath), pinPath)
}

const SYSROOT_PREFIX = "sysroot/"
const SYSROOT_ROOT = "sysroot"
const ENV_STAGE_DIR = "WAFFLE_WASI_LIBC_STAGE_DIR"

/**
 * Direct Linux `renameat2(AT_FDCWD, src, AT_FDCWD, dst, RENAME_NOREPLACE)` helper.
 * Never falls back to ordinary `rename(2)` or recursive copy on ENOSYS/EINVAL/ENOTSUP/EXDEV.
 */
const RENAMEAT2_NOREPLACE_PY = [
  "import ctypes, errno, os, sys",
  "libc = ctypes.CDLL(None, use_errno=True)",
  "fn = libc.renameat2",
  "fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]",
  "fn.restype = ctypes.c_int",
  "rc = fn(-100, os.fsencode(sys.argv[1]), -100, os.fsencode(sys.argv[2]), 1)",
  "if rc != 0:",
  "    err = ctypes.get_errno()",
  "    name = errno.errorcode.get(err, f'ERRNO_{err}')",
  "    sys.stderr.write(f'{name}: {os.strerror(err)}\\n')",
  "    sys.exit(1)",
].join("\n")

function lstatOrNull(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path)
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return undefined
    }
    throw error
  }
}

const C_OUTPUTS = "sysroot-outputs.txt"
const CXX_OUTPUTS = "cxx-sysroot-outputs.txt"

/** The complete producer inventory, including libc++ private headers. Only the triple varies. */
export function wasiCxxSysrootOutputs(target: WasiTarget = DEFAULT_WASI_TARGET): readonly string[] {
  return readFileSync(resolve(import.meta.dirname, "wasi-cxx-sysroot-outputs.txt"), "utf8")
    .replaceAll(DEFAULT_WASI_TARGET, target)
    .trimEnd()
    .split("\n")
}

function matchesContract(
  sysroot: string,
  target: WasiTarget,
  file: string,
  outputs: readonly string[],
): boolean {
  const path = resolve(sysroot, "share", target, file)
  if (!lstatOrNull(path)?.isFile()) return false
  return readFileSync(path, "utf8") === outputs.join("\n") + "\n"
}

function hasFiles(sysroot: string, outputs: readonly string[]): boolean {
  return outputs.every((rel) => lstatOrNull(resolve(sysroot, rel))?.isFile())
}

export function hasProducerOutputContract(
  sysroot: string,
  target: WasiTarget = DEFAULT_WASI_TARGET,
): boolean {
  return matchesContract(sysroot, target, C_OUTPUTS, wasiSysrootOutputs(target))
}

export function hasCxxProducerOutputContract(
  sysroot: string,
  target: WasiTarget = DEFAULT_WASI_TARGET,
  outputs = wasiCxxSysrootOutputs(target),
): boolean {
  return matchesContract(sysroot, target, CXX_OUTPUTS, outputs)
}

export function hasCxxSysrootOutputs(
  sysroot: string,
  target: WasiTarget = DEFAULT_WASI_TARGET,
): boolean {
  const outputs = wasiCxxSysrootOutputs(target)
  return hasCxxProducerOutputContract(sysroot, target, outputs) && hasFiles(sysroot, outputs)
}

export function hasSysrootOutputs(
  sysroot: string,
  target: WasiTarget = DEFAULT_WASI_TARGET,
  cpp = false,
): boolean {
  return (
    hasProducerOutputContract(sysroot, target) &&
    hasFiles(sysroot, wasiSysrootOutputs(target)) &&
    (!cpp || hasCxxSysrootOutputs(sysroot, target))
  )
}

function sdkVersion(sdk: string): string | undefined {
  const compiler = resolve(sdk, "bin/clang")
  try {
    accessSync(compiler, constants.X_OK)
    const version = resolve(sdk, "VERSION")
    if (!statSync(compiler).isFile() || !statSync(version).isFile()) return
    return readFileSync(version, "utf8")
  } catch {
    return
  }
}

/** Ignore system clang installations. An explicit SDK must never fall through to PATH. */
export function findWasiSdk(pin: WasiLibcPin, env: NodeJS.ProcessEnv = process.env) {
  const roots = env.WASI_SDK_PATH
    ? [resolve(env.WASI_SDK_PATH)]
    : (env.PATH ?? "")
        .split(delimiter)
        .filter((entry) => basename(entry) === "bin")
        .map(dirname)
  for (const root of roots) {
    const sdk = resolve(root)
    const version = sdkVersion(sdk)
    if (!version) continue
    const lines = version.split("\n")
    if (
      lines[0] === pin.wasiSdkBuildVersion &&
      lines[1] === `wasi-libc: ${pin.wasiSdkLibcRevision}` &&
      lines[2] === `llvm: ${pin.llvmRevision.slice(0, 12)}`
    )
      return { sdk, version }
  }
  if (env.WASI_SDK_PATH) throw sdkError(pin, env.WASI_SDK_PATH)
}

function sdkError(pin: WasiLibcPin, path?: string): Error {
  const reason = path ? `Invalid SDK at ${path}. ` : ""
  return new Error(
    `${reason}Set WASI_SDK_PATH to wasi-sdk ${pin.wasiSdkVersion} with wasi-libc ${pin.wasiSdkLibcRevision} (VERSION and executable bin/clang), or unset WASI_SDK_PATH and put that SDK's bin directory on PATH.`,
  )
}

export function resolveWasiSdk(pin: WasiLibcPin, env: NodeJS.ProcessEnv = process.env) {
  const match = findWasiSdk(pin, env)
  if (!match) throw sdkError(pin)
  return match
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

export interface InstallWasiLibcOptions {
  readonly fetch?: (url: string, init?: RequestInit) => Promise<Response>
  /** The sysroot to install; defaults to `wasm32-wasip1`. */
  readonly target?: WasiTarget
  readonly cpp?: boolean
}

async function loadVerifiedTarballBytes(
  archive: WasiLibcAsset,
  env: NodeJS.ProcessEnv,
  archiveOverride: string | undefined,
  options: InstallWasiLibcOptions,
): Promise<Uint8Array> {
  let bytes: Uint8Array
  if (archiveOverride) {
    bytes = readFileSync(resolve(archiveOverride))
  } else {
    const response = await releaseDownload(archive.url, {
      expectedSha256: archive.sha256,
      env,
      fetch: options.fetch,
    })
    assert.ok(
      response.ok,
      `Failed to download ${archive.asset} (${response.status}): ${archive.url}`,
    )
    bytes = new Uint8Array(await response.arrayBuffer())
  }
  const actual = sha256(bytes)
  assert.equal(
    actual,
    archive.sha256,
    `Waffle libc SHA-256 mismatch for ${archive.asset}: expected ${archive.sha256}, got ${actual}`,
  )
  return bytes
}

/** Reads one file of the pinned libc's source, which its release publishes with the sysroots. */
export async function readWasiLibcSource(
  waffleRoot: string,
  path: string,
  env: NodeJS.ProcessEnv = process.env,
  options: Pick<InstallWasiLibcOptions, "fetch"> = {},
): Promise<Uint8Array> {
  const { sourceAsset, sourceSha256, sourceUrl, tag } = readWasiLibcPin(waffleRoot)
  const source = { asset: sourceAsset, sha256: sourceSha256, url: sourceUrl }
  const bytes = await loadVerifiedTarballBytes(source, env, undefined, options)
  const file = readUpstreamTarGzFile(bytes, path, sourceAsset)
  assert.ok(file, `${tag} has no ${path}`)
  return file
}

function prepareStagingDirectory(
  parent: string,
  outputName: string,
  env: NodeJS.ProcessEnv,
): string {
  const provided = env[ENV_STAGE_DIR]
  if (!provided) {
    return mkdtempSync(join(parent, `.${outputName}.install-stage.`))
  }
  const staging = resolve(provided)
  assert.equal(
    dirname(staging),
    parent,
    `${ENV_STAGE_DIR} must be a sibling of the destination directory: ${staging}`,
  )
  const stat = lstatOrNull(staging)
  assert.ok(
    stat && stat.isDirectory(),
    `${ENV_STAGE_DIR} must be an existing directory: ${staging}`,
  )
  assert.equal(
    readdirSync(staging).length,
    0,
    `${ENV_STAGE_DIR} must be empty before installation: ${staging}`,
  )
  return staging
}

function publishDirectoryNoReplace(
  staging: string,
  destination: string,
  env: NodeJS.ProcessEnv,
): void {
  if (process.platform !== "linux") {
    throw new Error(
      `Atomic no-replace directory publish requires Linux renameat2(RENAME_NOREPLACE) (got ${process.platform})`,
    )
  }
  try {
    execFileSync("python3", ["-I", "-c", RENAMEAT2_NOREPLACE_PY, staging, destination], {
      env,
      stdio: "pipe",
    })
  } catch (error) {
    const output = error instanceof Error && "stderr" in error ? error.stderr : undefined
    const stderr =
      typeof output === "string" || Buffer.isBuffer(output) ? output.toString().trim() : ""
    if (/^(EEXIST|ENOTEMPTY)\b/.test(stderr)) {
      throw new Error(`Sysroot output path already exists: ${destination}`, { cause: error })
    }
    const detail = stderr || (error instanceof Error ? error.message : String(error))
    throw new Error(
      `Atomic renameat2(RENAME_NOREPLACE) failed for ${staging} -> ${destination}: ${detail}`,
      { cause: error },
    )
  }
}

async function readSysrootArchive(
  sysroot: WasiSysrootAsset,
  override: string | undefined,
  env: NodeJS.ProcessEnv,
  options: InstallWasiLibcOptions,
) {
  const bytes = await loadVerifiedTarballBytes(sysroot, env, override, options)
  const { files, directories } = readDeterministicTarGzEntries(bytes, sysroot.asset, false)
  assert.ok(files.size > 0, `${sysroot.asset}: archive contains no files`)
  for (const dir of directories) {
    assert.ok(
      dir === SYSROOT_ROOT || dir.startsWith(SYSROOT_PREFIX),
      `${sysroot.asset}: unexpected directory outside ${SYSROOT_PREFIX}: ${dir}`,
    )
  }
  for (const path of files.keys()) {
    assert.ok(
      path.startsWith(SYSROOT_PREFIX),
      `${sysroot.asset}: unexpected entry outside ${SYSROOT_PREFIX}: ${path}`,
    )
  }
  return files
}

function extractFiles(staging: string, files: ReadonlyMap<string, Buffer>) {
  for (const [path, payload] of files) {
    const output = resolve(staging, path.slice(SYSROOT_PREFIX.length))
    assert.ok(output.startsWith(`${staging}/`), `extracted path escapes staging: ${path}`)
    mkdirSync(dirname(output), { recursive: true })
    writeFileSync(output, payload, { mode: 0o644, flag: "wx" })
  }
}

/** Publish the verified C tree and optional disjoint C++ companion as one directory. */
export async function installWasiLibcSysroot(
  waffleRoot: string,
  destination: string,
  env: NodeJS.ProcessEnv = process.env,
  options: InstallWasiLibcOptions = {},
): Promise<void> {
  const target = options.target ?? DEFAULT_WASI_TARGET
  const output = resolve(destination)
  assert.ok(!lstatOrNull(output), `Sysroot output path already exists: ${output}`)
  const pin = readWasiLibcPin(waffleRoot)
  resolveWasiSdk(pin, env)
  const files = await readSysrootArchive(
    pin.sysroots[target],
    env.WAFFLE_WASI_LIBC_ARCHIVE,
    env,
    options,
  )
  if (options.cpp) {
    const companion = await readSysrootArchive(
      pin.cxxSysroots[target],
      env.WAFFLE_WASI_CXX_ARCHIVE,
      env,
      options,
    )
    for (const [path, bytes] of companion) {
      assert.ok(!files.has(path), `C and C++ sysroot archives overlap at ${path}`)
      files.set(path, bytes)
    }
  }
  const parent = dirname(output)
  mkdirSync(parent, { recursive: true })
  const staging = prepareStagingDirectory(parent, basename(output), env)
  try {
    extractFiles(staging, files)
    for (const file of options.cpp ? [C_OUTPUTS, CXX_OUTPUTS] : [C_OUTPUTS]) {
      assert.ok(
        lstatOrNull(resolve(staging, "share", target, file))?.isFile(),
        `Missing producer output contract: share/${target}/${file}`,
      )
    }
    assert.ok(
      hasSysrootOutputs(staging, target, options.cpp),
      `${target}: extracted sysroot is missing required outputs or differs from the producer contract`,
    )
    publishDirectoryNoReplace(staging, output, env)
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

export function parseSysrootArgs(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    options: { target: { type: "string" }, cpp: { type: "boolean" } },
    allowPositionals: true,
  })
  return {
    target: parseWasiTarget(values.target ?? DEFAULT_WASI_TARGET),
    cpp: Boolean(values.cpp),
    positionals,
  }
}

// Node resolves links in `import.meta.url` but not in `process.argv[1]`, and installers link packages.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const { target, cpp, positionals } = parseSysrootArgs(process.argv.slice(2))
  const [waffleRoot, destination, extra] = positionals
  if (!waffleRoot || !destination || extra !== undefined)
    throw new Error(
      "Usage: wasi-libc-install.ts [--target TRIPLE] [--cpp] WAFFLE_ROOT NEW_OUTPUT_DIRECTORY",
    )
  await installWasiLibcSysroot(waffleRoot, destination, process.env, { target, cpp })
  process.stdout.write(`Installed pinned Waffle sysroot: ${resolve(destination)}\n`)
}
