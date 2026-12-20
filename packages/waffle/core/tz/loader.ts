import { TZ_ARCHIVE_RAW_BYTES } from "./index-data.js"
import { lookupZoneEntry, type ZoneEntry } from "./lookup.js"

const GZIP_FORMAT = "gzip" as const

export interface TzBlobsModule {
  readonly TZ_BLOBS_RAW_BYTES: number
  readonly TZ_BLOBS_GZIP_BASE64: string
}

export interface TzBlobStore {
  /** Lazily loads the concatenated raw TZif archive and returns a fresh unshared copy. */
  readArchiveCopy(): Promise<Uint8Array>
  /** Reads a fresh copy of the slim TZif bytes for a validated `ZoneEntry`. */
  readEntry(entry: ZoneEntry): Promise<Uint8Array>
  /** Case-sensitive zone lookup + lazy TZif read. Returns `undefined` without loading blobs on miss. */
  readZone(zoneId: string): Promise<Uint8Array | undefined>
  /** Reports whether the lazy blob payload has already been loaded and decoded. */
  isLoaded(): boolean
}

function decodeBase64(encoded: string): Uint8Array<ArrayBuffer> {
  const binary = atob(encoded)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

async function decompressGzip(compressed: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream(GZIP_FORMAT))
  const buffer = await new Response(stream).arrayBuffer()
  return new Uint8Array(buffer, 0, buffer.byteLength)
}

async function decodeBlobsModule(loadModule: () => Promise<TzBlobsModule>): Promise<Uint8Array> {
  const mod = await loadModule()
  if (mod.TZ_BLOBS_RAW_BYTES !== TZ_ARCHIVE_RAW_BYTES) {
    throw new Error(
      `TZif blob payload length mismatch: module declares ${mod.TZ_BLOBS_RAW_BYTES}, index expects ${TZ_ARCHIVE_RAW_BYTES}`,
    )
  }
  const compressed = decodeBase64(mod.TZ_BLOBS_GZIP_BASE64)
  const decoded = await decompressGzip(compressed)
  if (decoded.byteLength !== mod.TZ_BLOBS_RAW_BYTES) {
    throw new Error(
      `Decoded TZif archive size mismatch: got ${decoded.byteLength}, expected ${mod.TZ_BLOBS_RAW_BYTES}`,
    )
  }
  return decoded
}

function defaultLoadBlobsModule(): Promise<TzBlobsModule> {
  return import("./blobs.js")
}

/**
 * Creates a lazy TZif blob store with concurrent first-load coalescing and retry on failed load.
 * Keeps the cached decompressed archive private and never caches a rejected import or decode promise.
 */
export function createTzBlobStore(
  loadModule: () => Promise<TzBlobsModule> = defaultLoadBlobsModule,
): TzBlobStore {
  let archiveBytes: Uint8Array | undefined
  let inFlight: Promise<Uint8Array> | undefined

  const ensureArchive = (): Promise<Uint8Array> => {
    if (archiveBytes !== undefined) return Promise.resolve(archiveBytes)
    if (inFlight !== undefined) return inFlight
    const pending = decodeBlobsModule(loadModule).then(
      (bytes) => {
        archiveBytes = bytes
        inFlight = undefined
        return bytes
      },
      (error: unknown) => {
        inFlight = undefined
        throw error
      },
    )
    inFlight = pending
    return pending
  }

  const readArchiveCopy = async (): Promise<Uint8Array> => (await ensureArchive()).slice()

  const readEntry = async (entry: ZoneEntry): Promise<Uint8Array> => {
    const archive = await ensureArchive()
    const end = entry.offset + entry.byteLength
    if (entry.offset < 0 || entry.byteLength < 0 || end > archive.byteLength) {
      throw new RangeError(`TZif slice out of bounds for ${entry.id}`)
    }
    return archive.slice(entry.offset, end)
  }

  const readZone = async (zoneId: string): Promise<Uint8Array | undefined> => {
    const entry = lookupZoneEntry(zoneId)
    if (entry === undefined) return undefined
    return readEntry(entry)
  }

  const isLoaded = (): boolean => archiveBytes !== undefined

  return { readArchiveCopy, readEntry, readZone, isLoaded }
}

const defaultBlobStore = createTzBlobStore()

/** Reads the slim TZif bytes for a case-sensitive IANA zone ID, loading the blob payload lazily. */
export function readZoneTzif(zoneId: string): Promise<Uint8Array | undefined> {
  return defaultBlobStore.readZone(zoneId)
}

/** Reads the slim TZif bytes for a previously resolved `ZoneEntry`, loading blobs lazily. */
export function readZoneEntryTzif(entry: ZoneEntry): Promise<Uint8Array> {
  return defaultBlobStore.readEntry(entry)
}

/** Reports whether the default lazy TZif blob payload has been loaded in this realm. */
export function isTzBlobsLoaded(): boolean {
  return defaultBlobStore.isLoaded()
}
