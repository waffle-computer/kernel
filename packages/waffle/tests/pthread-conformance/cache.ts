import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { join, relative, resolve } from "node:path"
import {
  readWasiLibcPin,
  resolveWasiSdk,
  WASI_THREADS_TARGET,
} from "../../../../tools/wasi-libc-install.ts"
import { cThreadCompilerEnvironment } from "../../scripts/build-c-thread-fixture.ts"
import {
  digest,
  pinnedSysrootIdentity,
  type FileDigest,
  type ReleaseSysrootIdentity,
} from "../../scripts/fixture-sysroot.ts"

export const PTHREAD_CACHE_SCHEMA = 1 as const
export const PTHREAD_CACHE_RECEIPT = "receipt.json"
const PTHREAD_CACHE_ENTRY_PREFIX = `v${PTHREAD_CACHE_SCHEMA}-`
const PTHREAD_CACHE_STAGE_PREFIX = ".staging-"
const RENAME_CONFLICT_CODES: ReadonlySet<string> = new Set([
  "EEXIST",
  "ENOTEMPTY",
  "EISDIR",
  "ENOTDIR",
])
const SOURCE_EXTENSIONS = [".c", ".h"] as const
const PTHREAD_RECIPE_FILES = ["build.ts", "cache.ts", "page.ts"] as const
const MONOREPO_RECIPE_FILES = [
  "packages/waffle/tests/fixtures/libc-fixture.h",
  "packages/waffle/core/control/thread-limits.ts",
  "packages/waffle/scripts/wasi-libc.json",
  "packages/waffle/scripts/build-wasi-libc.sh",
  "packages/waffle/scripts/fixture-sysroot.ts",
  "packages/waffle/scripts/build-c-thread-fixture.ts",
  "tools/program-build-tools.ts",
  "tools/waffle-process.cfg",
  "tools/wasi-libc-install.ts",
] as const

interface CacheReceipt {
  readonly schema: typeof PTHREAD_CACHE_SCHEMA
  readonly key: string
  readonly files: Readonly<Record<string, string>>
}

export interface PthreadCacheRecipe {
  readonly programs: readonly string[]
  readonly unthreaded: readonly string[]
  readonly sockets: readonly string[]
  readonly unwinding: readonly string[]
  readonly cancelPrograms: readonly string[]
  readonly maxProcessThreads: number
  readonly threadedMaxMemory: number
  readonly unthreadedMaxMemory: number
  readonly signalLocksSource: string
  readonly signalLocksFlags: readonly string[]
}

interface PthreadCacheKeyOptions {
  readonly recipe: PthreadCacheRecipe
  readonly pthreadDir?: string
  readonly waffleRoot?: string
  readonly monorepoRoot?: string
  readonly env?: NodeJS.ProcessEnv
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly ccVersion?: string
  readonly wasiSdkVersion?: string
  readonly sysrootIdentity?: ReleaseSysrootIdentity
  readonly libcSourceSha256?: string
}

interface PrepareCachedArtifactsOptions {
  readonly scratchDir: string
  readonly cacheRoot: string | undefined
  readonly cacheKey: string | undefined
  readonly programs: readonly string[]
  readonly signal: AbortSignal
  readonly compile: (outputDir: string) => Promise<void>
  readonly verify: (binaryDir: string) => Promise<void>
  readonly onCacheHit?: (entryDir: string) => void
}

interface PreparedCachedArtifacts {
  readonly binaryDir: string
  readonly hit: boolean
}

/** Normalizes `PTHREAD_FIXTURE_CACHE`, stripping any trailing slashes before staging or lookup. */
export function resolveCacheRoot(rawCacheDir: string | undefined): string | undefined {
  const trimmed = rawCacheDir?.trim()
  if (!trimmed) return undefined
  return resolve(trimmed)
}

/** Immutable child directory under `cacheRoot` owned by one exact `(schema, cacheKey)`. */
export function cacheEntryDir(cacheRoot: string, cacheKey: string): string {
  return join(resolve(cacheRoot), `${PTHREAD_CACHE_ENTRY_PREFIX}${cacheKey}`)
}

function expectedArtifactNames(programs: readonly string[]): string[] {
  return programs.concat(programs.map((program) => `${program}.wasm`))
}

function errnoCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined
  return typeof error.code === "string" ? error.code : undefined
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return false
    throw error
  }
}

function collectSourceFiles(directory: string, out: string[]): void {
  const entries = readdirSync(directory, { withFileTypes: true }).toSorted((left, right) =>
    left.name.localeCompare(right.name, "en"),
  )
  for (const entry of entries) {
    const full = join(directory, entry.name)
    if (entry.isDirectory()) {
      collectSourceFiles(full, out)
      continue
    }
    if (!entry.isFile()) continue
    if (SOURCE_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) out.push(full)
  }
}

function collectPthreadInputDigests(
  pthreadDir: string,
  monorepoRoot: string,
): readonly FileDigest[] {
  const digests: FileDigest[] = []
  const sources: string[] = []
  collectSourceFiles(pthreadDir, sources)
  for (const file of sources) {
    const rel = relative(pthreadDir, file).replaceAll("\\", "/")
    digests.push({ path: `pthread/${rel}`, sha256: digest(readFileSync(file)) })
  }
  for (const name of PTHREAD_RECIPE_FILES) {
    const full = join(pthreadDir, name)
    if (isRegularFile(full))
      digests.push({ path: `pthread/${name}`, sha256: digest(readFileSync(full)) })
  }
  for (const rel of MONOREPO_RECIPE_FILES) {
    const full = join(monorepoRoot, rel)
    if (isRegularFile(full)) digests.push({ path: rel, sha256: digest(readFileSync(full)) })
  }
  digests.sort((left, right) => left.path.localeCompare(right.path, "en"))
  return digests
}

function readHostCompilerVersion(env: NodeJS.ProcessEnv): string {
  const result = Bun.spawnSync(["cc", "--version"], {
    env: cThreadCompilerEnvironment(env),
    stdout: "pipe",
    stderr: "pipe",
  })
  if (result.exitCode !== 0)
    throw new Error(`cc --version failed (${result.exitCode})\n${result.stderr.toString("utf8")}`)
  return result.stdout.toString("utf8").trim()
}

/** Content-addressed identity covering C fixtures, headers, build recipe, pinned sysroot and compilers. */
export function computePthreadCacheKey(options: PthreadCacheKeyOptions): string {
  const pthreadDir = resolve(options.pthreadDir ?? import.meta.dir)
  const waffleRoot = resolve(options.waffleRoot ?? resolve(import.meta.dir, "../.."))
  const monorepoRoot = resolve(options.monorepoRoot ?? resolve(waffleRoot, "../.."))
  const env = options.env ?? process.env
  const pin = readWasiLibcPin(waffleRoot)
  const wasiSdkVersion = options.wasiSdkVersion ?? resolveWasiSdk(pin, env).version.trim()
  const sysrootIdentity =
    options.sysrootIdentity ?? pinnedSysrootIdentity(WASI_THREADS_TARGET, waffleRoot)
  const libcSourceSha256 = options.libcSourceSha256 ?? pin.sourceSha256
  const ccVersion = options.ccVersion ?? readHostCompilerVersion(env)
  const files = collectPthreadInputDigests(pthreadDir, monorepoRoot)
  return digest(
    JSON.stringify({
      schema: PTHREAD_CACHE_SCHEMA,
      platform: options.platform ?? process.platform,
      arch: options.arch ?? process.arch,
      ccVersion,
      wasiSdkVersion,
      sysrootIdentity,
      libcSourceSha256,
      recipe: options.recipe,
      files,
    }),
  )
}

function readReceipt(entryDir: string): CacheReceipt | undefined {
  const receiptPath = join(entryDir, PTHREAD_CACHE_RECEIPT)
  if (!isRegularFile(receiptPath)) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(receiptPath, "utf8"))
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
  const record = parsed as Record<string, unknown>
  if (record.schema !== PTHREAD_CACHE_SCHEMA || typeof record.key !== "string") return undefined
  const files = record.files
  if (!files || typeof files !== "object" || Array.isArray(files)) return undefined
  return {
    schema: PTHREAD_CACHE_SCHEMA,
    key: record.key,
    files: files as Readonly<Record<string, string>>,
  }
}

/** Verifies an immutable cache entry's receipt and every cached binary's SHA-256 digest. */
export function cacheEntryReady(
  entryDir: string,
  cacheKey: string,
  programs: readonly string[],
): boolean {
  const receipt = readReceipt(entryDir)
  if (!receipt || receipt.key !== cacheKey) return false
  const expected = expectedArtifactNames(programs)
  if (Object.keys(receipt.files).length !== expected.length) return false
  for (const name of expected) {
    const expectedSha = receipt.files[name]
    if (typeof expectedSha !== "string") return false
    const path = join(entryDir, name)
    if (!isRegularFile(path)) return false
    if (digest(readFileSync(path)) !== expectedSha) return false
  }
  return true
}

function stageArtifacts(
  sourceDir: string,
  staging: string,
  cacheKey: string,
  programs: readonly string[],
  signal: AbortSignal,
): void {
  const files: Record<string, string> = {}
  for (const name of expectedArtifactNames(programs)) {
    signal.throwIfAborted()
    const destination = join(staging, name)
    copyFileSync(join(sourceDir, name), destination)
    files[name] = digest(readFileSync(destination))
  }
  const receipt: CacheReceipt = { schema: PTHREAD_CACHE_SCHEMA, key: cacheKey, files }
  writeFileSync(join(staging, PTHREAD_CACHE_RECEIPT), `${JSON.stringify(receipt, null, 2)}\n`)
}

function pathExists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return false
    throw error
  }
}

function commitStage(
  staging: string,
  entryDir: string,
  cacheKey: string,
  programs: readonly string[],
): string | undefined {
  try {
    renameSync(staging, entryDir)
    return entryDir
  } catch (error) {
    const code = errnoCode(error)
    if (!code || !RENAME_CONFLICT_CODES.has(code)) throw error
    if (cacheEntryReady(entryDir, cacheKey, programs)) return entryDir
    console.warn(`Skipping pthread fixture cache publication; unverified path exists: ${entryDir}`)
    return undefined
  }
}

function removeStageIfPresent(staging: string): void {
  if (!pathExists(staging)) return
  rmSync(staging, { recursive: true, force: true })
}

/**
 * Stages into a unique directory inside `cacheRoot` and atomically publishes to an immutable
 * key-addressed child. Never removes `cacheRoot` or an already-published winning entry.
 */
export function publishCacheEntry(options: {
  readonly sourceDir: string
  readonly cacheRoot: string
  readonly cacheKey: string
  readonly programs: readonly string[]
  readonly signal: AbortSignal
}): string | undefined {
  const { sourceDir, cacheKey, programs, signal } = options
  signal.throwIfAborted()
  const root = resolve(options.cacheRoot)
  const entryDir = cacheEntryDir(root, cacheKey)
  mkdirSync(root, { recursive: true })
  if (cacheEntryReady(entryDir, cacheKey, programs)) return entryDir
  if (pathExists(entryDir)) {
    if (cacheEntryReady(entryDir, cacheKey, programs)) return entryDir
    console.warn(`Skipping pthread fixture cache publication; unverified path exists: ${entryDir}`)
    return undefined
  }
  const staging = mkdtempSync(join(root, PTHREAD_CACHE_STAGE_PREFIX))
  try {
    stageArtifacts(sourceDir, staging, cacheKey, programs, signal)
    signal.throwIfAborted()
    return commitStage(staging, entryDir, cacheKey, programs)
  } finally {
    removeStageIfPresent(staging)
  }
}

/** Reuses a verified immutable cache entry, or compiles, verifies, and publishes a new one. */
export async function prepareCachedArtifacts(
  options: PrepareCachedArtifactsOptions,
): Promise<PreparedCachedArtifacts> {
  const { scratchDir, cacheRoot, cacheKey, programs, signal, compile, verify, onCacheHit } = options
  const entryDir = cacheRoot && cacheKey ? cacheEntryDir(cacheRoot, cacheKey) : undefined
  const hit =
    entryDir !== undefined &&
    cacheKey !== undefined &&
    cacheEntryReady(entryDir, cacheKey, programs)
  const binaryDir = hit ? entryDir : scratchDir
  if (hit) onCacheHit?.(entryDir)
  else await compile(scratchDir)
  await verify(binaryDir)
  if (cacheRoot && cacheKey && !hit)
    publishCacheEntry({ sourceDir: scratchDir, cacheRoot, cacheKey, programs, signal })
  return { binaryDir, hit }
}
