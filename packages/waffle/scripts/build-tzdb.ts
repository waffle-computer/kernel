import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { gzipSync } from "node:zlib"

/** Pinned standard-IANA (`main`, preserving negative DST) tzdata release inputs. */
export const PINNED_TZDATA = {
  version: "2026e",
  format: "main",
  zicFlags: ["-b", "slim"],
  zicVersion: "zic (tzcode) 2026e",
  sourceUrl: "https://data.iana.org/time-zones/releases/tzdata2026e.tar.gz",
  sourceSha256: "b26882805f26aac59d5b222978e6580484b834ccdc98be89df2f05a6dc53a652",
  sourceFiles: [
    "africa",
    "antarctica",
    "asia",
    "australasia",
    "europe",
    "northamerica",
    "southamerica",
    "etcetera",
    "factory",
    "backward",
  ],
  tzdataZiSha256: "a37ece24ccd153ebad2c458f430023eb6811f6c6648c77096442a22e3b5065cf",
} as const

export const DEFAULT_TZDATA_ZI_PATH = "/usr/share/zoneinfo/tzdata.zi"
const TZIF_MAGIC_ASCII = "TZif"
const TZIF_MAGIC_LENGTH = 4
const DUBLIN_ZONE_ID = "Europe/Dublin"
const DUBLIN_NEGATIVE_DST_FOOTER = "\nIST-1GMT0,M10.5.0,M3.5.0/1\n"
const GZIP_HEADER_MIN_BYTES = 10
const GZIP_MTIME_START = 4
const GZIP_MTIME_END = 8
const GZIP_OS_BYTE_INDEX = 9
const GZIP_OS_UNKNOWN = 0xff
const GZIP_LEVEL_MAX = 9
const TEMP_PREFIX = "waffle-build-tzdb-"

const CliFlag = {
  CHECK: "--check",
  FETCH: "--fetch",
  TARBALL: "--tarball",
  ZI: "--zi",
  ZIC: "--zic",
} as const

export interface TzdataVersionMetadata {
  readonly version: string
  readonly format: string
  readonly zicFlags: readonly string[]
  readonly zicVersion: string
  readonly sourceUrl: string
  readonly sourceSha256: string
  readonly sourceFiles: readonly string[]
  readonly tzdataZiSha256: string
  readonly zoneCount: number
  readonly canonicalCount: number
  readonly linkCount: number
  readonly uniqueBlobCount: number
  readonly blobArchiveRawBytes: number
  readonly blobArchiveSha256: string
  readonly compressedArchiveBytes: number
  readonly compressedArchiveSha256: string
}

export interface GeneratedTzdbArtifacts {
  readonly metadata: TzdataVersionMetadata
  readonly indexDataSource: string
  readonly blobsSource: string
  readonly versionJson: string
  readonly rawArchive: Uint8Array
}

interface ParsedDeclarations {
  readonly canonicals: readonly string[]
  readonly links: ReadonlyMap<string, string>
}

interface CliOptions {
  readonly check: boolean
  readonly fetch: boolean
  readonly tarballPath?: string
  readonly ziPath?: string
  readonly zicBin: string
}

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex")
}

export function deterministicGzip(bytes: Uint8Array): Uint8Array {
  const compressed = new Uint8Array(gzipSync(bytes, { level: GZIP_LEVEL_MAX }))
  if (compressed.byteLength < GZIP_HEADER_MIN_BYTES) {
    throw new Error("Unexpected truncated gzip output")
  }
  for (let index = GZIP_MTIME_START; index < GZIP_MTIME_END; index += 1) {
    compressed[index] = 0
  }
  compressed[GZIP_OS_BYTE_INDEX] = GZIP_OS_UNKNOWN
  return compressed
}

function compareAscii(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function parseDeclarationLine(
  rawLine: string,
  canonicals: Set<string>,
  links: Map<string, string>,
): void {
  const commentIndex = rawLine.indexOf("#")
  const cleanLine = (commentIndex >= 0 ? rawLine.slice(0, commentIndex) : rawLine).trim()
  if (cleanLine.length === 0) return
  const fields = cleanLine.split(/\s+/)
  const keyword = fields[0]
  if (keyword === "Z" || keyword === "Zone") {
    const zoneId = fields[1]
    if (zoneId !== undefined && zoneId.length > 0) canonicals.add(zoneId)
    return
  }
  if (keyword === "L" || keyword === "Link") {
    const target = fields[1]
    const linkName = fields[2]
    if (target !== undefined && linkName !== undefined) links.set(linkName, target)
  }
}

function parseDeclarations(sources: readonly string[]): ParsedDeclarations {
  const canonicals = new Set<string>()
  const links = new Map<string, string>()
  for (const source of sources) {
    for (const line of source.split("\n")) {
      parseDeclarationLine(line, canonicals, links)
    }
  }
  for (const [linkName, target] of links) {
    if (!canonicals.has(target)) {
      throw new Error(`Link ${linkName} points to unknown canonical zone ${target}`)
    }
    if (canonicals.has(linkName)) {
      throw new Error(`Zone ${linkName} declared as both canonical and link`)
    }
  }
  return {
    canonicals: Array.from(canonicals).toSorted(compareAscii),
    links,
  }
}

function collectCompiledZoneFiles(
  rootDir: string,
  currentDir: string,
  out: Map<string, Uint8Array>,
): void {
  const entries = readdirSync(currentDir, { withFileTypes: true })
  for (const entry of entries) {
    const fullPath = join(currentDir, entry.name)
    if (entry.isDirectory()) {
      collectCompiledZoneFiles(rootDir, fullPath, out)
      continue
    }
    const relPath = relative(rootDir, fullPath).replaceAll("\\", "/")
    const bytes = new Uint8Array(readFileSync(fullPath))
    const magic = Buffer.from(bytes.subarray(0, TZIF_MAGIC_LENGTH)).toString("ascii")
    if (magic !== TZIF_MAGIC_ASCII) {
      throw new Error(`Compiled zone ${relPath} does not start with TZif magic`)
    }
    out.set(relPath, bytes)
  }
}

function assertNegativeDstPreserved(files: ReadonlyMap<string, Uint8Array>): void {
  const dublin = files.get(DUBLIN_ZONE_ID)
  if (dublin === undefined) {
    throw new Error(`Compiled archive is missing ${DUBLIN_ZONE_ID}`)
  }
  const text = Buffer.from(dublin).toString("latin1")
  if (!text.endsWith(DUBLIN_NEGATIVE_DST_FOOTER)) {
    throw new Error(
      `${DUBLIN_ZONE_ID} does not preserve standard-IANA main negative DST footer (got ${JSON.stringify(text.slice(-40))})`,
    )
  }
}

function assertDeclarationsMatchCompiled(
  declarations: ParsedDeclarations,
  files: ReadonlyMap<string, Uint8Array>,
): void {
  const expectedCount = declarations.canonicals.length + declarations.links.size
  if (files.size !== expectedCount) {
    throw new Error(
      `Compiled file count (${files.size}) does not match declarations (${expectedCount})`,
    )
  }
  for (const canonicalId of declarations.canonicals) {
    if (!files.has(canonicalId)) {
      throw new Error(`Missing compiled TZif file for canonical zone ${canonicalId}`)
    }
  }
  for (const [linkName, target] of declarations.links) {
    const linkBytes = files.get(linkName)
    const targetBytes = files.get(target)
    if (linkBytes === undefined || targetBytes === undefined) {
      throw new Error(`Missing compiled TZif file for link ${linkName} -> ${target}`)
    }
    if (Buffer.compare(linkBytes, targetBytes) !== 0) {
      throw new Error(`Link ${linkName} bytes differ from target ${target}`)
    }
  }
}

function deduplicateBlobs(
  canonicals: readonly string[],
  files: ReadonlyMap<string, Uint8Array>,
): {
  readonly uniqueBlobs: readonly Uint8Array[]
  readonly blobLengths: readonly number[]
  readonly canonicalBlobAliases: readonly string[]
} {
  const blobIndexByHash = new Map<string, number>()
  const uniqueBlobs: Uint8Array[] = []
  const blobLengths: number[] = []
  const canonicalBlobAliases: string[] = []
  for (let canonicalIndex = 0; canonicalIndex < canonicals.length; canonicalIndex += 1) {
    const zoneId = canonicals[canonicalIndex]!
    const bytes = files.get(zoneId)!
    const digest = sha256Hex(bytes)
    const existing = blobIndexByHash.get(digest)
    if (existing !== undefined) {
      canonicalBlobAliases.push(`${canonicalIndex}=${existing}`)
      continue
    }
    const nextIndex = uniqueBlobs.length
    blobIndexByHash.set(digest, nextIndex)
    uniqueBlobs.push(bytes)
    blobLengths.push(bytes.byteLength)
    if (nextIndex !== canonicalIndex) {
      canonicalBlobAliases.push(`${canonicalIndex}=${nextIndex}`)
    }
  }
  return { uniqueBlobs, blobLengths, canonicalBlobAliases }
}

function renderIndexDataSource(params: {
  readonly canonicals: readonly string[]
  readonly blobLengths: readonly number[]
  readonly canonicalBlobAliases: readonly string[]
  readonly linkLines: readonly string[]
  readonly rawArchiveBytes: number
}): string {
  const zoneCount = params.canonicals.length + params.linkLines.length
  return [
    "// Generated by packages/waffle/scripts/build-tzdb.ts from pinned standard-IANA main tzdata.",
    `export const TZDATA_VERSION = ${JSON.stringify(PINNED_TZDATA.version)} as const`,
    `export const TZ_ZONE_COUNT = ${zoneCount}`,
    `export const TZ_CANONICAL_COUNT = ${params.canonicals.length}`,
    `export const TZ_UNIQUE_BLOB_COUNT = ${params.blobLengths.length}`,
    `export const TZ_ARCHIVE_RAW_BYTES = ${params.rawArchiveBytes}`,
    "export const TZ_CANONICAL_NAMES =",
    `  ${JSON.stringify(params.canonicals.join("\n"))}`,
    "export const TZ_BLOB_LENGTHS =",
    `  ${JSON.stringify(params.blobLengths.join(","))}`,
    `export const TZ_CANONICAL_BLOB_ALIASES = ${JSON.stringify(params.canonicalBlobAliases.join("\n"))}`,
    "export const TZ_LINKS =",
    `  ${JSON.stringify(params.linkLines.join("\n"))}`,
    "",
  ].join("\n")
}

function renderBlobsSource(rawBytes: number, gzipBase64: string): string {
  return [
    "// Generated by packages/waffle/scripts/build-tzdb.ts from pinned standard-IANA main tzdata.",
    `export const TZ_BLOBS_RAW_BYTES = ${rawBytes}`,
    "export const TZ_BLOBS_GZIP_BASE64 =",
    `  ${JSON.stringify(gzipBase64)}`,
    "",
  ].join("\n")
}

function renderVersionJson(metadata: TzdataVersionMetadata): string {
  const sourceFileLines = metadata.sourceFiles.map((file) => `    ${JSON.stringify(file)}`)
  return [
    "{",
    `  "version": ${JSON.stringify(metadata.version)},`,
    `  "format": ${JSON.stringify(metadata.format)},`,
    `  "zicFlags": [${metadata.zicFlags.map((flag) => JSON.stringify(flag)).join(", ")}],`,
    `  "zicVersion": ${JSON.stringify(metadata.zicVersion)},`,
    `  "sourceUrl": ${JSON.stringify(metadata.sourceUrl)},`,
    `  "sourceSha256": ${JSON.stringify(metadata.sourceSha256)},`,
    '  "sourceFiles": [',
    sourceFileLines.join(",\n"),
    "  ],",
    `  "tzdataZiSha256": ${JSON.stringify(metadata.tzdataZiSha256)},`,
    `  "zoneCount": ${metadata.zoneCount},`,
    `  "canonicalCount": ${metadata.canonicalCount},`,
    `  "linkCount": ${metadata.linkCount},`,
    `  "uniqueBlobCount": ${metadata.uniqueBlobCount},`,
    `  "blobArchiveRawBytes": ${metadata.blobArchiveRawBytes},`,
    `  "blobArchiveSha256": ${JSON.stringify(metadata.blobArchiveSha256)},`,
    `  "compressedArchiveBytes": ${metadata.compressedArchiveBytes},`,
    `  "compressedArchiveSha256": ${JSON.stringify(metadata.compressedArchiveSha256)}`,
    "}",
    "",
  ].join("\n")
}

function buildTzdbArtifactsFromCompiledDir(
  compiledDir: string,
  declarationSources: readonly string[],
  zicVersion: string,
): GeneratedTzdbArtifacts {
  const declarations = parseDeclarations(declarationSources)
  const files = new Map<string, Uint8Array>()
  collectCompiledZoneFiles(compiledDir, compiledDir, files)
  assertNegativeDstPreserved(files)
  assertDeclarationsMatchCompiled(declarations, files)

  const canonicalIndexById = new Map<string, number>()
  for (let index = 0; index < declarations.canonicals.length; index += 1) {
    canonicalIndexById.set(declarations.canonicals[index]!, index)
  }
  const linkLines = Array.from(declarations.links.keys())
    .toSorted(compareAscii)
    .map((linkName) => `${linkName}=${canonicalIndexById.get(declarations.links.get(linkName)!)!}`)

  const { uniqueBlobs, blobLengths, canonicalBlobAliases } = deduplicateBlobs(
    declarations.canonicals,
    files,
  )
  const rawArchive = new Uint8Array(Buffer.concat(uniqueBlobs))
  const compressedArchive = deterministicGzip(rawArchive)
  const gzipBase64 = Buffer.from(compressedArchive).toString("base64")

  const metadata: TzdataVersionMetadata = {
    version: PINNED_TZDATA.version,
    format: PINNED_TZDATA.format,
    zicFlags: PINNED_TZDATA.zicFlags,
    zicVersion,
    sourceUrl: PINNED_TZDATA.sourceUrl,
    sourceSha256: PINNED_TZDATA.sourceSha256,
    sourceFiles: PINNED_TZDATA.sourceFiles,
    tzdataZiSha256: PINNED_TZDATA.tzdataZiSha256,
    zoneCount: declarations.canonicals.length + linkLines.length,
    canonicalCount: declarations.canonicals.length,
    linkCount: linkLines.length,
    uniqueBlobCount: uniqueBlobs.length,
    blobArchiveRawBytes: rawArchive.byteLength,
    blobArchiveSha256: sha256Hex(rawArchive),
    compressedArchiveBytes: compressedArchive.byteLength,
    compressedArchiveSha256: sha256Hex(compressedArchive),
  }

  return {
    metadata,
    indexDataSource: renderIndexDataSource({
      canonicals: declarations.canonicals,
      blobLengths,
      canonicalBlobAliases,
      linkLines,
      rawArchiveBytes: rawArchive.byteLength,
    }),
    blobsSource: renderBlobsSource(rawArchive.byteLength, gzipBase64),
    versionJson: renderVersionJson(metadata),
    rawArchive,
  }
}

function readZicVersion(zicBin = "zic"): string {
  return execFileSync(zicBin, ["--version"], { encoding: "utf8" }).trim()
}

export function compileTzdbFromZi(
  ziPath = DEFAULT_TZDATA_ZI_PATH,
  zicBin = "zic",
): GeneratedTzdbArtifacts {
  const ziText = readFileSync(ziPath, "utf8")
  const actualSha = sha256Hex(ziText)
  if (actualSha !== PINNED_TZDATA.tzdataZiSha256) {
    throw new Error(
      `tzdata.zi SHA-256 mismatch at ${ziPath}: expected ${PINNED_TZDATA.tzdataZiSha256}, got ${actualSha}`,
    )
  }
  const zicVersion = readZicVersion(zicBin)
  const scratchDir = mkdtempSync(join(tmpdir(), TEMP_PREFIX))
  try {
    const outputDir = join(scratchDir, "zoneinfo")
    const zicArgs: readonly string[] = PINNED_TZDATA.zicFlags
    execFileSync(zicBin, zicArgs.concat(["-d", outputDir, ziPath]))
    return buildTzdbArtifactsFromCompiledDir(outputDir, [ziText], zicVersion)
  } finally {
    rmSync(scratchDir, { recursive: true, force: true })
  }
}

function compileTzdbFromTarball(tarballPath: string, zicBin = "zic"): GeneratedTzdbArtifacts {
  const tarballBytes = new Uint8Array(readFileSync(tarballPath))
  const actualSha = sha256Hex(tarballBytes)
  if (actualSha !== PINNED_TZDATA.sourceSha256) {
    throw new Error(
      `tzdata tarball SHA-256 mismatch at ${tarballPath}: expected ${PINNED_TZDATA.sourceSha256}, got ${actualSha}`,
    )
  }
  const zicVersion = readZicVersion(zicBin)
  const scratchDir = mkdtempSync(join(tmpdir(), TEMP_PREFIX))
  try {
    const extractDir = join(scratchDir, "src")
    const outputDir = join(scratchDir, "zoneinfo")
    mkdirSync(extractDir, { recursive: true })
    mkdirSync(outputDir, { recursive: true })
    execFileSync("tar", ["-xzf", tarballPath, "-C", extractDir])
    const inputPaths = PINNED_TZDATA.sourceFiles.map((fileName) => join(extractDir, fileName))
    const sources = inputPaths.map((filePath) => readFileSync(filePath, "utf8"))
    const zicArgs: readonly string[] = PINNED_TZDATA.zicFlags
    execFileSync(zicBin, zicArgs.concat(["-d", outputDir], inputPaths))
    return buildTzdbArtifactsFromCompiledDir(outputDir, sources, zicVersion)
  } finally {
    rmSync(scratchDir, { recursive: true, force: true })
  }
}

async function fetchPinnedTarball(targetPath: string): Promise<void> {
  const response = await fetch(PINNED_TZDATA.sourceUrl)
  if (!response.ok) {
    throw new Error(`Failed to fetch ${PINNED_TZDATA.sourceUrl}: HTTP ${response.status}`)
  }
  const bytes = new Uint8Array(await response.arrayBuffer())
  const actualSha = sha256Hex(bytes)
  if (actualSha !== PINNED_TZDATA.sourceSha256) {
    throw new Error(
      `Fetched tarball SHA-256 mismatch: expected ${PINNED_TZDATA.sourceSha256}, got ${actualSha}`,
    )
  }
  writeFileSync(targetPath, bytes)
}

function parseCliArgs(args: readonly string[]): CliOptions {
  let check = false
  let fetchMode = false
  let tarballPath: string | undefined
  let ziPath: string | undefined
  let zicBin = "zic"
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!
    if (arg === CliFlag.CHECK) {
      check = true
      continue
    }
    if (arg === CliFlag.FETCH) {
      fetchMode = true
      continue
    }
    if (arg === CliFlag.TARBALL) {
      tarballPath = args[++index]
      continue
    }
    if (arg === CliFlag.ZI) {
      ziPath = args[++index]
      continue
    }
    if (arg === CliFlag.ZIC) {
      zicBin = args[++index] ?? "zic"
      continue
    }
    throw new Error(`Unknown build-tzdb argument: ${arg}`)
  }
  return { check, fetch: fetchMode, tarballPath, ziPath, zicBin }
}

function coreTzDirectory(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../core/tz")
}

function verifyGeneratedMatch(tzDir: string, artifacts: GeneratedTzdbArtifacts): void {
  const expectedFiles: readonly (readonly [string, string])[] = [
    ["index-data.ts", artifacts.indexDataSource],
    ["blobs.ts", artifacts.blobsSource],
    ["tzdata-version.json", artifacts.versionJson],
  ]
  for (const [fileName, expected] of expectedFiles) {
    const filePath = join(tzDir, fileName)
    if (!existsSync(filePath)) {
      throw new Error(`Missing generated tz file: ${filePath}`)
    }
    const actual = readFileSync(filePath, "utf8")
    if (actual !== expected) {
      throw new Error(`Generated tz file out of date: ${filePath}`)
    }
  }
}

async function runCli(args: readonly string[]): Promise<void> {
  const options = parseCliArgs(args)
  let artifacts: GeneratedTzdbArtifacts
  if (options.tarballPath !== undefined) {
    artifacts = compileTzdbFromTarball(options.tarballPath, options.zicBin)
  } else if (options.fetch) {
    const scratchDir = mkdtempSync(join(tmpdir(), TEMP_PREFIX))
    try {
      const tarballPath = join(scratchDir, `tzdata${PINNED_TZDATA.version}.tar.gz`)
      await fetchPinnedTarball(tarballPath)
      artifacts = compileTzdbFromTarball(tarballPath, options.zicBin)
    } finally {
      rmSync(scratchDir, { recursive: true, force: true })
    }
  } else {
    artifacts = compileTzdbFromZi(options.ziPath ?? DEFAULT_TZDATA_ZI_PATH, options.zicBin)
  }

  const tzDir = coreTzDirectory()
  if (options.check) {
    verifyGeneratedMatch(tzDir, artifacts)
    console.log(
      `tzdb check passed: ${artifacts.metadata.version} (${artifacts.metadata.zoneCount} zones, ${artifacts.metadata.uniqueBlobCount} unique blobs, ${artifacts.metadata.blobArchiveRawBytes} B raw)`,
    )
    return
  }

  mkdirSync(tzDir, { recursive: true })
  writeFileSync(join(tzDir, "index-data.ts"), artifacts.indexDataSource, "utf8")
  writeFileSync(join(tzDir, "blobs.ts"), artifacts.blobsSource, "utf8")
  writeFileSync(join(tzDir, "tzdata-version.json"), artifacts.versionJson, "utf8")
  console.log(
    `generated core/tz (${artifacts.metadata.version}): ${artifacts.metadata.zoneCount} zones, ${artifacts.metadata.uniqueBlobCount} unique blobs, ${artifacts.metadata.blobArchiveRawBytes} B raw, ${artifacts.metadata.compressedArchiveBytes} B gz`,
  )
}

if (import.meta.main) {
  await runCli(process.argv.slice(2))
}
