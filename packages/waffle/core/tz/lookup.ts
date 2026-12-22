import {
  TZ_AMBIENT_OVERRIDES,
  TZ_ARCHIVE_RAW_BYTES,
  TZ_BLOB_LENGTHS,
  TZ_CANONICAL_BLOB_ALIASES,
  TZ_CANONICAL_NAMES,
  TZ_LINKS,
  TZ_PRIMARY_LINK_INDICES,
} from "./index-data.js"

const NON_PRINTABLE_ASCII_RE = /[^!-~]/
const PATH_SEPARATOR = "/"
const ROOT_DIR_KEY = ""
const ROOT_DIR_ALIAS = "/"
const DOT_SEGMENT = "."
const PARENT_SEGMENT = ".."
const NUL_CHAR = "\0"
const ENTRY_SEPARATOR = "\n"
const LIST_SEPARATOR = ","
const PAIR_SEPARATOR = "="
const ECMA_UTC_CANONICAL = "UTC"
const EXCLUDED_AMBIENT_ZONE = "Factory"
const UTC_AMBIENT_TARGETS = new Set(["Etc/UTC", "Etc/GMT"])

export const ZoneEntryKind = Object.freeze({
  DIRECTORY: "directory",
  FILE: "file",
} as const)

export type ZoneEntryKind = (typeof ZoneEntryKind)[keyof typeof ZoneEntryKind]

export interface ZoneEntry {
  readonly id: string
  readonly canonicalId: string
  readonly blobIndex: number
  readonly offset: number
  readonly byteLength: number
}

export type ZoneDirectoryEntry =
  | {
      readonly kind: typeof ZoneEntryKind.DIRECTORY
      readonly name: string
      readonly path: string
    }
  | {
      readonly kind: typeof ZoneEntryKind.FILE
      readonly name: string
      readonly path: string
      readonly entry: ZoneEntry
    }

export type ZonePathLookup =
  | {
      readonly kind: typeof ZoneEntryKind.DIRECTORY
      readonly path: string
      readonly entries: readonly ZoneDirectoryEntry[]
    }
  | {
      readonly kind: typeof ZoneEntryKind.FILE
      readonly path: string
      readonly entry: ZoneEntry
    }

interface TzIndex {
  readonly zonesById: ReadonlyMap<string, ZoneEntry>
  readonly ambientByLowerId: ReadonlyMap<string, string>
  readonly dirsByPath: ReadonlyMap<string, readonly ZoneDirectoryEntry[]>
  readonly childrenByDir: ReadonlyMap<string, ReadonlyMap<string, ZoneDirectoryEntry>>
  readonly allIds: readonly string[]
}

let cachedIndex: TzIndex | undefined

function compareAscii(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

/** Lowercases printable ASCII strings, rejecting non-ASCII, control, and whitespace characters. */
export function toAsciiLower(input: string): string | undefined {
  if (NON_PRINTABLE_ASCII_RE.test(input)) return undefined
  return input.toLowerCase()
}

function parseBlobOffsets(lengthsText: string): {
  readonly offsets: Uint32Array
  readonly lengths: Uint32Array
} {
  const parts = lengthsText.split(LIST_SEPARATOR)
  const offsets = new Uint32Array(parts.length)
  const lengths = new Uint32Array(parts.length)
  let cursor = 0
  for (let index = 0; index < parts.length; index += 1) {
    const length = Number(parts[index]!)
    offsets[index] = cursor
    lengths[index] = length
    cursor += length
  }
  if (cursor !== TZ_ARCHIVE_RAW_BYTES) {
    throw new Error(`Corrupt tz index byte total: ${cursor} !== ${TZ_ARCHIVE_RAW_BYTES}`)
  }
  return { offsets, lengths }
}

function parseIndexPairs(text: string): ReadonlyMap<number, number> {
  const aliases = new Map<number, number>()
  if (text.length === 0) return aliases
  for (const line of text.split(ENTRY_SEPARATOR)) {
    const splitAt = line.indexOf(PAIR_SEPARATOR)
    if (splitAt < 0) continue
    aliases.set(Number(line.slice(0, splitAt)), Number(line.slice(splitAt + 1)))
  }
  return aliases
}

function parseStringPairs(text: string): ReadonlyMap<string, string> {
  const pairs = new Map<string, string>()
  if (text.length === 0) return pairs
  for (const line of text.split(ENTRY_SEPARATOR)) {
    const splitAt = line.indexOf(PAIR_SEPARATOR)
    if (splitAt < 0) continue
    pairs.set(line.slice(0, splitAt), line.slice(splitAt + 1))
  }
  return pairs
}

function parseIndexSet(text: string): ReadonlySet<number> {
  const indices = new Set<number>()
  if (text.length === 0) return indices
  for (const token of text.split(LIST_SEPARATOR)) {
    indices.add(Number(token))
  }
  return indices
}

function ambientTargetForCanonical(canonicalId: string): string | undefined {
  if (canonicalId === EXCLUDED_AMBIENT_ZONE) return undefined
  if (UTC_AMBIENT_TARGETS.has(canonicalId)) return ECMA_UTC_CANONICAL
  return canonicalId
}

function ambientTargetForLink(
  linkIndex: number,
  linkId: string,
  canonicalId: string,
  primaryLinkIndices: ReadonlySet<number>,
  ambientOverrides: ReadonlyMap<string, string>,
): string {
  const override = ambientOverrides.get(linkId)
  if (override !== undefined) return override
  if (primaryLinkIndices.has(linkIndex)) return linkId
  if (UTC_AMBIENT_TARGETS.has(canonicalId)) return ECMA_UTC_CANONICAL
  return canonicalId
}

function ensureDirectoryMap(
  dirBuilders: Map<string, Map<string, ZoneDirectoryEntry>>,
  dirPath: string,
): Map<string, ZoneDirectoryEntry> {
  const existing = dirBuilders.get(dirPath)
  if (existing !== undefined) return existing
  const created = new Map<string, ZoneDirectoryEntry>()
  dirBuilders.set(dirPath, created)
  return created
}

function insertZoneIntoTree(
  dirBuilders: Map<string, Map<string, ZoneDirectoryEntry>>,
  entry: ZoneEntry,
): void {
  const segments = entry.id.split(PATH_SEPARATOR)
  let parentPath = ROOT_DIR_KEY
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index]!
    const nextPath = parentPath === ROOT_DIR_KEY ? segment : `${parentPath}/${segment}`
    const parentChildren = ensureDirectoryMap(dirBuilders, parentPath)
    if (!parentChildren.has(segment)) {
      parentChildren.set(segment, {
        kind: ZoneEntryKind.DIRECTORY,
        name: segment,
        path: nextPath,
      })
    }
    ensureDirectoryMap(dirBuilders, nextPath)
    parentPath = nextPath
  }
  const leafName = segments[segments.length - 1]!
  ensureDirectoryMap(dirBuilders, parentPath).set(leafName, {
    kind: ZoneEntryKind.FILE,
    name: leafName,
    path: entry.id,
    entry,
  })
}

function populateCanonicals(
  canonicals: readonly string[],
  offsets: Uint32Array,
  lengths: Uint32Array,
  blobAliases: ReadonlyMap<number, number>,
  zonesById: Map<string, ZoneEntry>,
  ambientByLowerId: Map<string, string>,
  dirBuilders: Map<string, Map<string, ZoneDirectoryEntry>>,
): void {
  for (let index = 0; index < canonicals.length; index += 1) {
    const id = canonicals[index]!
    const blobIndex = blobAliases.get(index) ?? index
    const entry: ZoneEntry = {
      id,
      canonicalId: id,
      blobIndex,
      offset: offsets[blobIndex]!,
      byteLength: lengths[blobIndex]!,
    }
    zonesById.set(id, entry)
    const ambientTarget = ambientTargetForCanonical(id)
    if (ambientTarget !== undefined) ambientByLowerId.set(id.toLowerCase(), ambientTarget)
    insertZoneIntoTree(dirBuilders, entry)
  }
}

function populateLinks(
  canonicals: readonly string[],
  primaryLinkIndices: ReadonlySet<number>,
  ambientOverrides: ReadonlyMap<string, string>,
  zonesById: Map<string, ZoneEntry>,
  ambientByLowerId: Map<string, string>,
  dirBuilders: Map<string, Map<string, ZoneDirectoryEntry>>,
): void {
  if (TZ_LINKS.length === 0) return
  const lines = TZ_LINKS.split(ENTRY_SEPARATOR)
  for (let linkIndex = 0; linkIndex < lines.length; linkIndex += 1) {
    const line = lines[linkIndex]!
    const splitAt = line.indexOf(PAIR_SEPARATOR)
    if (splitAt < 0) continue
    const linkId = line.slice(0, splitAt)
    const canonicalIndex = Number(line.slice(splitAt + 1))
    const canonicalId = canonicals[canonicalIndex]!
    const target = zonesById.get(canonicalId)!
    const entry: ZoneEntry = {
      id: linkId,
      canonicalId,
      blobIndex: target.blobIndex,
      offset: target.offset,
      byteLength: target.byteLength,
    }
    zonesById.set(linkId, entry)
    ambientByLowerId.set(
      linkId.toLowerCase(),
      ambientTargetForLink(linkIndex, linkId, canonicalId, primaryLinkIndices, ambientOverrides),
    )
    insertZoneIntoTree(dirBuilders, entry)
  }
}

function finalizeDirectoryMaps(dirBuilders: ReadonlyMap<string, Map<string, ZoneDirectoryEntry>>): {
  readonly dirsByPath: ReadonlyMap<string, readonly ZoneDirectoryEntry[]>
  readonly childrenByDir: ReadonlyMap<string, ReadonlyMap<string, ZoneDirectoryEntry>>
} {
  const dirsByPath = new Map<string, readonly ZoneDirectoryEntry[]>()
  const childrenByDir = new Map<string, ReadonlyMap<string, ZoneDirectoryEntry>>()
  for (const [dirPath, childMap] of dirBuilders) {
    const sorted = Array.from(childMap.values()).toSorted((left, right) =>
      compareAscii(left.name, right.name),
    )
    dirsByPath.set(dirPath, sorted)
    childrenByDir.set(dirPath, childMap)
  }
  return { dirsByPath, childrenByDir }
}

function getTzIndex(): TzIndex {
  if (cachedIndex !== undefined) return cachedIndex
  const canonicals = TZ_CANONICAL_NAMES.split(ENTRY_SEPARATOR)
  const { offsets, lengths } = parseBlobOffsets(TZ_BLOB_LENGTHS)
  const blobAliases = parseIndexPairs(TZ_CANONICAL_BLOB_ALIASES)
  const primaryLinkIndices = parseIndexSet(TZ_PRIMARY_LINK_INDICES)
  const ambientOverrides = parseStringPairs(TZ_AMBIENT_OVERRIDES)
  const zonesById = new Map<string, ZoneEntry>()
  const ambientByLowerId = new Map<string, string>()
  const dirBuilders = new Map<string, Map<string, ZoneDirectoryEntry>>()
  ensureDirectoryMap(dirBuilders, ROOT_DIR_KEY)
  populateCanonicals(
    canonicals,
    offsets,
    lengths,
    blobAliases,
    zonesById,
    ambientByLowerId,
    dirBuilders,
  )
  populateLinks(
    canonicals,
    primaryLinkIndices,
    ambientOverrides,
    zonesById,
    ambientByLowerId,
    dirBuilders,
  )
  const { dirsByPath, childrenByDir } = finalizeDirectoryMaps(dirBuilders)
  const allIds = Array.from(zonesById.keys()).toSorted(compareAscii)
  cachedIndex = { zonesById, ambientByLowerId, dirsByPath, childrenByDir, allIds }
  return cachedIndex
}

function isValidRelativeSegment(segment: string): boolean {
  if (segment.length === 0) return false
  if (segment === DOT_SEGMENT || segment === PARENT_SEGMENT) return false
  if (segment.includes(NUL_CHAR)) return false
  return true
}

function isValidRelativePath(path: string): boolean {
  if (path.length === 0 || path.includes(NUL_CHAR)) return false
  if (path.startsWith(PATH_SEPARATOR) || path.endsWith(PATH_SEPARATOR)) return false
  const segments = path.split(PATH_SEPARATOR)
  for (const segment of segments) {
    if (!isValidRelativeSegment(segment)) return false
  }
  return true
}

function normalizeDirectoryKey(dirPath: string): string | undefined {
  if (dirPath === ROOT_DIR_KEY || dirPath === ROOT_DIR_ALIAS) return ROOT_DIR_KEY
  if (!isValidRelativePath(dirPath)) return undefined
  return dirPath
}

/** Case-sensitive O(1) lookup for an IANA timezone entry (canonical or link). */
export function lookupZoneEntry(zoneId: string): ZoneEntry | undefined {
  if (!isValidRelativePath(zoneId)) return undefined
  return getTzIndex().zonesById.get(zoneId)
}

/** Case-sensitive check that `zoneId` is a valid IANA timezone identifier in the archive. */
export function isValidTimeZoneId(zoneId: string): boolean {
  return lookupZoneEntry(zoneId) !== undefined
}

/**
 * Validates an explicit `RuntimeOptions.timezone` value synchronously against the startup ID index.
 * Throws a `RangeError` for unknown names, wrong casing, path traversal, or offset strings.
 */
export function validateExplicitTimeZone(zoneId: string): string {
  if (isValidTimeZoneId(zoneId)) return zoneId
  throw new RangeError(`Invalid IANA timezone identifier: ${JSON.stringify(zoneId)}`)
}

/** Case-sensitive O(1) directory listing for `/usr/share/zoneinfo` subdirectories (`""` or `"/"` for root). */
export function listZoneDirectory(dirPath: string): readonly ZoneDirectoryEntry[] | undefined {
  const key = normalizeDirectoryKey(dirPath)
  if (key === undefined) return undefined
  return getTzIndex().dirsByPath.get(key)
}

/** Case-sensitive O(1) check whether `dirPath` is a directory under `/usr/share/zoneinfo`. */
export function isZoneDirectory(dirPath: string): boolean {
  const key = normalizeDirectoryKey(dirPath)
  if (key === undefined) return false
  return getTzIndex().dirsByPath.has(key)
}

/** Case-sensitive O(1) lookup of a single child entry within a zoneinfo directory. */
export function lookupZoneChild(
  dirPath: string,
  childName: string,
): ZoneDirectoryEntry | undefined {
  const key = normalizeDirectoryKey(dirPath)
  if (key === undefined) return undefined
  if (!isValidRelativeSegment(childName) || childName.includes(PATH_SEPARATOR)) return undefined
  return getTzIndex().childrenByDir.get(key)?.get(childName)
}

/** Case-sensitive O(1) lookup resolving a zoneinfo path to either a directory or a zone file. */
export function lookupZonePath(path: string): ZonePathLookup | undefined {
  if (path === ROOT_DIR_KEY || path === ROOT_DIR_ALIAS) {
    const entries = getTzIndex().dirsByPath.get(ROOT_DIR_KEY)!
    return { kind: ZoneEntryKind.DIRECTORY, path: ROOT_DIR_KEY, entries }
  }
  if (!isValidRelativePath(path)) return undefined
  const index = getTzIndex()
  const fileEntry = index.zonesById.get(path)
  if (fileEntry !== undefined) {
    return { kind: ZoneEntryKind.FILE, path, entry: fileEntry }
  }
  const dirEntries = index.dirsByPath.get(path)
  if (dirEntries !== undefined) {
    return { kind: ZoneEntryKind.DIRECTORY, path, entries: dirEntries }
  }
  return undefined
}

/** Returns all case-sensitive IANA timezone identifiers (canonical + links) in ASCII sort order. */
export function listAllTimeZoneIds(): readonly string[] {
  return getTzIndex().allIds
}

/** Internal helper for ambient ECMA-402 resolution: maps ASCII-lowercased IDs to primary IDs. */
export function lookupAmbientCanonicalId(asciiLowerId: string): string | undefined {
  return getTzIndex().ambientByLowerId.get(asciiLowerId)
}
