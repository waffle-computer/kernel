import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { brotliCompressSync, constants, gzipSync } from "node:zlib"
import type { AssetSizeEntry } from "./types.ts"

/** Program releases this harness has measured, by the digest of their catalog. */
const CATALOG_DIGESTS: Readonly<Record<string, string>> = {
  "programs-v0.0.42": "57ffcaf16a3ce260fd0814abc37f438cd4c55e9ef98630851fa28438087f3409",
  "programs-v0.0.43": "98a99acb33904b961f6118b28e7c704ec70e3de346a607b3f0e94e4e16cddbd0",
}
export const RELEASE_TAG = process.env["WAFFLE_PROGRAMS_TAG"] ?? "programs-v0.0.43"
export const CATALOG_URL = `https://packages.waffleos.dev/v1/program-releases/${RELEASE_TAG}/catalog.json`
export const CATALOG_SHA256 = catalogDigest(RELEASE_TAG)

function catalogDigest(tag: string): string {
  const digest = CATALOG_DIGESTS[tag]
  if (!digest) throw new Error(`No catalog digest is recorded for ${tag}`)
  return digest
}

export const HARNESS_ROOT = resolve(import.meta.dir, "..")
export const CACHE_DIR = join(HARNESS_ROOT, ".cache")
export const PROGRAMS_CACHE_DIR = join(CACHE_DIR, "programs", RELEASE_TAG)
export const UNKERNEL_CACHE_DIR = join(CACHE_DIR, "unkernel")
export const V86_CACHE_DIR = join(CACHE_DIR, "v86")

export const BENCH_PROGRAMS = [
  "bash",
  "dash",
  "clear",
  "which",
  "cat",
  "echo",
  "seq",
  "sort",
  "sha256sum",
  "wc",
  "head",
  "find",
  "grep",
  "rg",
  "git",
  "python",
  "mkdir",
  "rm",
  "cp",
  "ls",
  "env",
  "init",
] as const

export type BenchProgramId = (typeof BENCH_PROGRAMS)[number]

interface CatalogArtifact {
  readonly filename: string
  readonly bytes: number
  readonly sha256: string
}

interface CatalogProgram {
  readonly id: string
  readonly path: string
  readonly aliases: readonly string[]
  readonly wasm: string
  readonly prepared: {
    readonly revision: number
    readonly source: { readonly bytes: number; readonly sha256: string }
    readonly output: { readonly bytes: number; readonly sha256: string }
    readonly profile: string
    readonly fork: string | null
    readonly functions: readonly (readonly [number, number, number])[]
  }
}

interface CatalogPayload {
  readonly name: string
  readonly filename: string
  readonly mountPath: string
  readonly descriptor: {
    readonly compressedBytes: number
    readonly compressedSha256: string
    readonly tarBytes: number
    readonly payloadCount: number
    readonly payloadBytes: number
  }
}

interface CatalogFamily {
  readonly name: string
  readonly programs: readonly CatalogProgram[]
  readonly artifacts: readonly CatalogArtifact[]
  readonly payloads: readonly CatalogPayload[]
}

export interface ProgramCatalog {
  readonly schema: string
  readonly tag: string
  readonly assetBase: string
  readonly runtime: { readonly version: string; readonly waffleHostInterface: number }
  readonly families: readonly CatalogFamily[]
}

export interface CachedProgramEntry {
  readonly id: string
  readonly family: string
  readonly path: string
  readonly aliases: readonly string[]
  readonly wasmFile: string
  readonly localPath: string
  readonly rawBytes: number
  readonly sourceBytes: number
  readonly gzipBytes: number
  readonly brotliBytes: number
  readonly forkMode: string | null
  readonly prepared: CatalogProgram["prepared"]
}

export interface CachedProgramsManifest {
  readonly tag: string
  readonly runtimeVersion: string
  readonly programs: readonly CachedProgramEntry[]
  readonly pythonStdlib: {
    readonly localPath: string
    readonly mountPath: string
    readonly compressedBytes: number
    readonly sha256: string
  }
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

async function fetchVerified(url: string, destPath: string, expectedSha256?: string): Promise<Uint8Array> {
  if (existsSync(destPath)) {
    const cached = new Uint8Array(await readFile(destPath))
    if (!expectedSha256 || sha256Hex(cached) === expectedSha256) return cached
  }
  const res = await fetch(url)
  if (!res.ok) throw new Error(`GET ${url} failed with HTTP ${res.status}`)
  const bytes = new Uint8Array(await res.arrayBuffer())
  if (expectedSha256) {
    const actual = sha256Hex(bytes)
    if (actual !== expectedSha256) {
      throw new Error(`SHA-256 mismatch for ${url}: got ${actual}, expected ${expectedSha256}`)
    }
  }
  await writeFile(destPath, bytes)
  return bytes
}

export function compressSizes(bytes: Uint8Array): { rawBytes: number; gzipBytes: number; brotliBytes: number } {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const gzipBytes = gzipSync(buf, { level: 9 }).length
  const brotliBytes = brotliCompressSync(buf, {
    params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
  }).length
  return { rawBytes: bytes.byteLength, gzipBytes, brotliBytes }
}

export async function ensureWaffleProgramsCache(): Promise<CachedProgramsManifest> {
  await mkdir(PROGRAMS_CACHE_DIR, { recursive: true })
  const manifestPath = join(PROGRAMS_CACHE_DIR, "manifest.json")
  const catalogPath = join(PROGRAMS_CACHE_DIR, "catalog.json")
  const catalogBytes = await fetchVerified(CATALOG_URL, catalogPath, CATALOG_SHA256)
  const catalog = JSON.parse(new TextDecoder().decode(catalogBytes)) as ProgramCatalog
  if (existsSync(manifestPath)) {
    const existing = JSON.parse(await readFile(manifestPath, "utf8")) as CachedProgramsManifest
    if (
      existing.tag === RELEASE_TAG &&
      existing.programs.length >= BENCH_PROGRAMS.length &&
      existing.programs.every((p) => existsSync(p.localPath)) &&
      existsSync(existing.pythonStdlib.localPath)
    ) {
      return existing
    }
  }
  const wanted = new Set<string>(BENCH_PROGRAMS)
  const entries: CachedProgramEntry[] = []
  let pythonStdlib: CachedProgramsManifest["pythonStdlib"] | undefined

  for (const family of catalog.families) {
    const artifactByName = new Map(family.artifacts.map((a) => [a.filename, a]))
    for (const prog of family.programs) {
      if (!wanted.has(prog.id)) continue
      const art = artifactByName.get(prog.wasm)
      if (!art) throw new Error(`Missing artifact ${prog.wasm} in family ${family.name}`)
      const localPath = join(PROGRAMS_CACHE_DIR, prog.wasm)
      const wasmBytes = await fetchVerified(catalog.assetBase + prog.wasm, localPath, art.sha256)
      const gzArt = artifactByName.get(`${prog.wasm}.gz`)
      const brArt = artifactByName.get(`${prog.wasm}.br`)
      let gzipBytes = gzArt?.bytes
      let brotliBytes = brArt?.bytes
      if (gzipBytes === undefined || brotliBytes === undefined) {
        const computed = compressSizes(wasmBytes)
        gzipBytes ??= computed.gzipBytes
        brotliBytes ??= computed.brotliBytes
      }
      entries.push({
        id: prog.id,
        family: family.name,
        path: prog.path,
        aliases: prog.aliases,
        wasmFile: prog.wasm,
        localPath,
        rawBytes: wasmBytes.byteLength,
        sourceBytes: prog.prepared.source.bytes,
        gzipBytes,
        brotliBytes,
        forkMode: prog.prepared.fork,
        prepared: prog.prepared,
      })
    }
    if (family.name === "python") {
      const stdlib = family.payloads.find((p) => p.name === "stdlib")
      if (!stdlib) throw new Error("Missing python stdlib payload in catalog")
      const localPath = join(PROGRAMS_CACHE_DIR, stdlib.filename)
      await fetchVerified(
        catalog.assetBase + stdlib.filename,
        localPath,
        stdlib.descriptor.compressedSha256,
      )
      pythonStdlib = {
        localPath,
        mountPath: stdlib.mountPath,
        compressedBytes: stdlib.descriptor.compressedBytes,
        sha256: stdlib.descriptor.compressedSha256,
      }
    }
  }
  if (!pythonStdlib) throw new Error("Python stdlib was not populated")
  const manifest: CachedProgramsManifest = {
    tag: RELEASE_TAG,
    runtimeVersion: catalog.runtime.version,
    programs: entries,
    pythonStdlib,
  }
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  return manifest
}

export const WAFFLE_OS_SELECTED_FAMILIES = [
  "init",
  "hostctl",
  "coreutils",
  "findutils",
  "grep",
  "ripgrep",
  "sed",
  "diffutils",
  "jq",
  "tar",
  "python",
  "dash",
  "bash",
  "btop",
] as const

export async function ensureWaffleOsProgramsMirror(): Promise<ReadonlyMap<string, string>> {
  await mkdir(PROGRAMS_CACHE_DIR, { recursive: true })
  const catalogPath = join(PROGRAMS_CACHE_DIR, "catalog.json")
  const catalogBytes = await fetchVerified(CATALOG_URL, catalogPath, CATALOG_SHA256)
  const catalog = JSON.parse(new TextDecoder().decode(catalogBytes)) as ProgramCatalog
  const selected = new Set<string>(WAFFLE_OS_SELECTED_FAMILIES)
  const fileMap = new Map<string, string>()

  for (const family of catalog.families) {
    if (!selected.has(family.name)) continue
    const artifactByName = new Map(family.artifacts.map((a) => [a.filename, a]))
    for (const prog of family.programs) {
      const art = artifactByName.get(prog.wasm)
      if (!art) throw new Error(`Missing artifact ${prog.wasm} in family ${family.name}`)
      const localPath = join(PROGRAMS_CACHE_DIR, prog.wasm)
      await fetchVerified(catalog.assetBase + prog.wasm, localPath, art.sha256)
      fileMap.set(prog.wasm, localPath)
    }
    for (const payload of family.payloads) {
      const localPath = join(PROGRAMS_CACHE_DIR, payload.filename)
      await fetchVerified(
        catalog.assetBase + payload.filename,
        localPath,
        payload.descriptor.compressedSha256,
      )
      fileMap.set(payload.filename, localPath)
    }
  }
  return fileMap
}

export async function ensureUnkernelDistro(): Promise<string> {
  await mkdir(UNKERNEL_CACHE_DIR, { recursive: true })
  process.env.UNKERNEL_CACHE_DIR = UNKERNEL_CACHE_DIR
  const { fetchDistro } = await import("unkernel/node")
  return fetchDistro("alpine")
}

export async function ensureV86Images(): Promise<{
  readonly buildrootPath: string
  readonly seabiosPath: string
  readonly vgabiosPath: string
}> {
  await mkdir(V86_CACHE_DIR, { recursive: true })
  const buildrootPath = join(V86_CACHE_DIR, "buildroot-bzimage68.bin")
  await fetchVerified("https://i.copy.sh/buildroot-bzimage68.bin", buildrootPath)
  const seabiosPath = "/work/projects/references/v86/bios/seabios.bin"
  const vgabiosPath = "/work/projects/references/v86/bios/vgabios.bin"
  if (!existsSync(seabiosPath) || !existsSync(vgabiosPath)) {
    throw new Error("Missing v86 BIOS files under /work/projects/references/v86/bios/")
  }
  return { buildrootPath, seabiosPath, vgabiosPath }
}

export function programSizeEntries(manifest: CachedProgramsManifest): AssetSizeEntry[] {
  const rows: AssetSizeEntry[] = manifest.programs.map((p) => ({
    name: `program:${p.id}`,
    category: "waffle-program",
    rawBytes: p.rawBytes,
    gzipBytes: p.gzipBytes,
    brotliBytes: p.brotliBytes,
    notes: `src=${p.sourceBytes}B fork=${p.forkMode ?? "none"} ratio=${(p.rawBytes / Math.max(1, p.sourceBytes)).toFixed(2)}x`,
  }))
  rows.push({
    name: "program:python-stdlib.tar.gz",
    category: "waffle-program",
    rawBytes: manifest.pythonStdlib.compressedBytes,
    gzipBytes: manifest.pythonStdlib.compressedBytes,
    brotliBytes: manifest.pythonStdlib.compressedBytes,
    notes: `mount=${manifest.pythonStdlib.mountPath}`,
  })
  return rows
}

if (import.meta.main) {
  console.log("Preparing Waffle programs cache...")
  const manifest = await ensureWaffleProgramsCache()
  console.log(`Cached ${manifest.programs.length} Waffle benchmark programs + python stdlib`)
  const osMirror = await ensureWaffleOsProgramsMirror()
  console.log(`Cached ${osMirror.size} Waffle OS local mirror artifacts (${RELEASE_TAG})`)
  console.log("Preparing unkernel Alpine EROFS cache...")
  const alpinePath = await ensureUnkernelDistro()
  console.log(`Cached unkernel Alpine at ${alpinePath}`)
  console.log("Preparing v86 Buildroot image cache...")
  const v86 = await ensureV86Images()
  console.log(`Cached v86 Buildroot at ${v86.buildrootPath}`)
}
