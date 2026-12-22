import { TZ_ARCHIVE_RAW_BYTES, TZ_BLOB_LENGTHS } from "./index-data.js"
import { lookupZoneEntry, type ZoneEntry } from "./lookup.js"

const GZIP_FORMAT = "gzip" as const

export interface TzBlobsModule {
  readonly unpackTzif: typeof import("./codec.js").unpackTzif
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
  /** Reports whether the lazy blob payload has been decompressed and validated. */
  isLoaded(): boolean
}

function decodeBase64(encoded: string): Uint8Array<ArrayBuffer> {
  // ES2023 typings predate the direct byte decoder. Older hosts still need atob.
  const bytesType = Uint8Array as Uint8ArrayConstructor & {
    fromBase64?(text: string): Uint8Array<ArrayBuffer>
  }
  if (bytesType.fromBase64) return bytesType.fromBase64(encoded)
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

type TzArchive = ReturnType<TzBlobsModule["unpackTzif"]>

async function decodeBlobsModule(loadModule: () => Promise<TzBlobsModule>): Promise<TzArchive> {
  const mod = await loadModule()
  if (mod.TZ_BLOBS_RAW_BYTES !== TZ_ARCHIVE_RAW_BYTES) {
    throw new Error(
      `TZif blob payload length mismatch: module declares ${mod.TZ_BLOBS_RAW_BYTES}, index expects ${TZ_ARCHIVE_RAW_BYTES}`,
    )
  }
  const compressed = decodeBase64(mod.TZ_BLOBS_GZIP_BASE64)
  const packed = await decompressGzip(compressed)
  return mod.unpackTzif(packed, TZ_BLOB_LENGTHS.split(",").map(Number), TZ_ARCHIVE_RAW_BYTES)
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
  let archive: TzArchive | undefined
  let inFlight: Promise<TzArchive> | undefined

  const ensureArchive = (): Promise<TzArchive> => {
    if (archive !== undefined) return Promise.resolve(archive)
    if (inFlight !== undefined) return inFlight
    const pending = decodeBlobsModule(loadModule).then(
      (loaded) => {
        archive = loaded
        inFlight = undefined
        return loaded
      },
      (error: unknown) => {
        inFlight = undefined
        throw error
      },
    )
    inFlight = pending
    return pending
  }

  const readArchiveCopy = async (): Promise<Uint8Array> => (await ensureArchive()).copy()

  const readEntry = async (entry: ZoneEntry): Promise<Uint8Array> => {
    const loaded = await ensureArchive()
    return loaded.entry(entry)
  }

  const readZone = async (zoneId: string): Promise<Uint8Array | undefined> => {
    const entry = lookupZoneEntry(zoneId)
    if (entry === undefined) return undefined
    return readEntry(entry)
  }

  const isLoaded = (): boolean => archive !== undefined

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
