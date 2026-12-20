import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import {
  FALLBACK_TIMEZONE,
  TZDATA_VERSION,
  TZ_ARCHIVE_RAW_BYTES,
  TZ_CANONICAL_COUNT,
  TZ_UNIQUE_BLOB_COUNT,
  TZ_ZONE_COUNT,
  ZoneEntryKind,
  createTzBlobStore,
  isTzBlobsLoaded,
  isValidTimeZoneId,
  isZoneDirectory,
  listAllTimeZoneIds,
  listZoneDirectory,
  lookupZoneChild,
  lookupZoneEntry,
  lookupZonePath,
  normalizeAmbientTimeZone,
  readZoneEntryTzif,
  readZoneTzif,
  resolveAmbientTimeZone,
  validateExplicitTimeZone,
  type ResolveAmbientTimeZoneOptions,
  type TzBlobStore,
  type TzBlobsModule,
  type ZoneDirectoryEntry,
  type ZoneEntry,
  type ZonePathLookup,
} from "../core/tz/index.js"
import { splitGraph } from "../tooling/runtime-size.ts"
import {
  DEFAULT_TZDATA_ZI_PATH,
  PINNED_TZDATA,
  compileTzdbFromZi,
  deterministicGzip,
  sha256Hex,
  type TzdataVersionMetadata,
} from "../scripts/build-tzdb.ts"

const PACKAGE_ROOT = resolve(import.meta.dir, "..")
const CORE_TZ_DIR = resolve(PACKAGE_ROOT, "core/tz")

const TZIF_HEADER_BYTES = 44
const TZIF_V1_TIME_BYTES = 4
const TZIF_V2_TIME_BYTES = 8
const TZIF_TTINFO_BYTES = 6
const TZIF_V1_LEAP_BYTES = 8
const TZIF_V2_LEAP_BYTES = 12
const ASCII_LF = 0x0a
const VERSION_TWO = "2"
const VERSION_THREE = "3"
const SECONDS_PER_HOUR = 3600
const SECONDS_PER_HALF_HOUR = 1800
const SECONDS_PER_45_MIN = 2700

interface ParsedTtinfo {
  readonly utoff: number
  readonly isdst: number
  readonly abbrev: string
}

interface ParsedTzif {
  readonly magic: string
  readonly version: string
  readonly transitions: readonly { readonly time: bigint; readonly type: ParsedTtinfo }[]
  readonly types: readonly ParsedTtinfo[]
  readonly footer: string
}

function compareAscii(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function readCString(bytes: Uint8Array, start: number, limit: number): string {
  let end = start
  while (end < limit && bytes[end] !== 0) end += 1
  return new TextDecoder("ascii").decode(bytes.subarray(start, end))
}

function parseTzifHeader(view: DataView, bytes: Uint8Array, offset: number) {
  const magic = new TextDecoder("ascii").decode(bytes.subarray(offset, offset + 4))
  const versionByte = bytes[offset + 4]!
  const version = versionByte === 0 ? "\0" : String.fromCharCode(versionByte)
  return {
    magic,
    version,
    isutcnt: view.getUint32(offset + 20, false),
    isstdcnt: view.getUint32(offset + 24, false),
    leapcnt: view.getUint32(offset + 28, false),
    timecnt: view.getUint32(offset + 32, false),
    typecnt: view.getUint32(offset + 36, false),
    charcnt: view.getUint32(offset + 40, false),
  }
}

function blockDataSize(
  header: ReturnType<typeof parseTzifHeader>,
  timeBytes: number,
  leapBytes: number,
): number {
  return (
    header.timecnt * (timeBytes + 1) +
    header.typecnt * TZIF_TTINFO_BYTES +
    header.charcnt +
    header.leapcnt * leapBytes +
    header.isstdcnt +
    header.isutcnt
  )
}

function parseTzif(bytes: Uint8Array): ParsedTzif {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const v1 = parseTzifHeader(view, bytes, 0)
  expect(v1.magic).toBe("TZif")
  expect(v1.version === VERSION_TWO || v1.version === VERSION_THREE).toBe(true)

  const v2HeaderOffset =
    TZIF_HEADER_BYTES + blockDataSize(v1, TZIF_V1_TIME_BYTES, TZIF_V1_LEAP_BYTES)
  const v2 = parseTzifHeader(view, bytes, v2HeaderOffset)
  expect(v2.magic).toBe("TZif")
  expect(v2.version).toBe(v1.version)

  const timesStart = v2HeaderOffset + TZIF_HEADER_BYTES
  const typeIdxStart = timesStart + v2.timecnt * TZIF_V2_TIME_BYTES
  const ttinfoStart = typeIdxStart + v2.timecnt
  const abbrevStart = ttinfoStart + v2.typecnt * TZIF_TTINFO_BYTES
  const abbrevEnd = abbrevStart + v2.charcnt
  const footerStart =
    v2HeaderOffset + TZIF_HEADER_BYTES + blockDataSize(v2, TZIF_V2_TIME_BYTES, TZIF_V2_LEAP_BYTES)

  const types: ParsedTtinfo[] = []
  for (let index = 0; index < v2.typecnt; index += 1) {
    const base = ttinfoStart + index * TZIF_TTINFO_BYTES
    const utoff = view.getInt32(base, false)
    const isdst = bytes[base + 4]!
    const abbrevIndex = bytes[base + 5]!
    types.push({ utoff, isdst, abbrev: readCString(bytes, abbrevStart + abbrevIndex, abbrevEnd) })
  }

  const transitions: { readonly time: bigint; readonly type: ParsedTtinfo }[] = []
  for (let index = 0; index < v2.timecnt; index += 1) {
    const time = view.getBigInt64(timesStart + index * TZIF_V2_TIME_BYTES, false)
    const typeIndex = bytes[typeIdxStart + index]!
    transitions.push({ time, type: types[typeIndex]! })
  }

  expect(bytes[footerStart]).toBe(ASCII_LF)
  expect(bytes[bytes.byteLength - 1]).toBe(ASCII_LF)
  const footer = new TextDecoder("ascii").decode(
    bytes.subarray(footerStart + 1, bytes.byteLength - 1),
  )

  return { magic: v2.magic, version: v2.version, transitions, types, footer }
}

describe("core/tz startup index and lazy split", () => {
  test("stays unloaded on cold boot and synchronous index operations", () => {
    expect(isTzBlobsLoaded()).toBe(false)
    expect(isValidTimeZoneId("America/New_York")).toBe(true)
    expect(validateExplicitTimeZone("Europe/Dublin")).toBe("Europe/Dublin")
    const tokyoEntry: ZoneEntry | undefined = lookupZoneEntry("Asia/Tokyo")
    expect(tokyoEntry?.byteLength).toBeGreaterThan(0)
    const rootEntries: readonly ZoneDirectoryEntry[] | undefined = listZoneDirectory("/")
    expect(rootEntries?.length).toBeGreaterThan(0)
    const rootLookup: ZonePathLookup | undefined = lookupZonePath("/")
    expect(rootLookup?.kind).toBe(ZoneEntryKind.DIRECTORY)
    expect(listAllTimeZoneIds().length).toBe(TZ_ZONE_COUNT)
    const ambientOptions: ResolveAmbientTimeZoneOptions = {}
    expect(isValidTimeZoneId(resolveAmbientTimeZone(ambientOptions))).toBe(true)
    expect(isTzBlobsLoaded()).toBe(false)
  })

  test("split bundle isolates core/tz/blobs.ts into a separate lazy chunk", async () => {
    const graph = await splitGraph(["core/tz/index.ts"], PACKAGE_ROOT)
    const eagerChunks = graph.flowChunks([])
    const lazyChunks = graph.flowChunks(["core/tz/blobs.ts"])

    const eagerInputs = Array.from(eagerChunks).flatMap((chunk) => graph.inputs(chunk))
    expect(eagerInputs).not.toContain("core/tz/blobs.ts")
    expect(lazyChunks.size).toBeGreaterThan(eagerChunks.size)

    const eagerGzip = graph.gzip(eagerChunks)
    const totalGzip = graph.gzip(lazyChunks)
    const blobChunkGzip = totalGzip - eagerGzip
    expect(eagerGzip).toBeGreaterThan(2_000)
    expect(eagerGzip).toBeLessThan(8_000)
    expect(blobChunkGzip).toBeGreaterThan(30_000)
    expect(blobChunkGzip).toBeLessThan(80_000)
  })
})

describe("core/tz case-sensitive lookup and ambient Intl resolution", () => {
  test("explicit lookup and validation are strictly case-sensitive and reject invalid paths", () => {
    expect(isValidTimeZoneId("America/New_York")).toBe(true)
    expect(isValidTimeZoneId("US/Eastern")).toBe(true)
    expect(isValidTimeZoneId("UTC")).toBe(true)
    expect(isValidTimeZoneId("Etc/UTC")).toBe(true)
    expect(validateExplicitTimeZone("America/New_York")).toBe("America/New_York")

    const rejected = [
      "",
      " ",
      "america/new_york",
      "AMERICA/NEW_YORK",
      "utc",
      "europe/dublin",
      "etc/gmt+5",
      " America/New_York",
      "America/New_York ",
      "/America/New_York",
      "/UTC",
      "/",
      "America/New_York/",
      "America//New_York",
      "../UTC",
      "America/../UTC",
      "America/./New_York",
      "./UTC",
      "UTC\0",
      "America/New_York\0",
      "+05:30",
      "-04:00",
      "__proto__",
      "constructor",
      "toString",
      "Mars/Olympus_Mons",
    ]
    for (const badId of rejected) {
      expect(isValidTimeZoneId(badId), badId).toBe(false)
      expect(lookupZoneEntry(badId), badId).toBeUndefined()
      expect(() => validateExplicitTimeZone(badId), badId).toThrow(RangeError)
    }
  })

  test("ambient Intl resolver normalizes legacy IDs, casing, and unknown/throwing hints", () => {
    const cases: readonly (readonly [unknown, string])[] = [
      ["US/Eastern", "America/New_York"],
      ["us/eastern", "America/New_York"],
      ["Asia/Calcutta", "Asia/Kolkata"],
      ["asia/calcutta", "Asia/Kolkata"],
      ["Europe/Kiev", "Europe/Kyiv"],
      ["Eire", "Europe/Dublin"],
      ["Japan", "Asia/Tokyo"],
      ["UTC", "UTC"],
      ["utc", "UTC"],
      ["Etc/UTC", "UTC"],
      ["etc/utc", "UTC"],
      ["Etc/UCT", "UTC"],
      ["UCT", "UTC"],
      ["Universal", "UTC"],
      ["Etc/Universal", "UTC"],
      ["Zulu", "UTC"],
      ["Etc/Zulu", "UTC"],
      ["america/new_york", "America/New_York"],
      ["EUROPE/DUBLIN", "Europe/Dublin"],
      ["etc/gmt+5", "Etc/GMT+5"],
      ["+05:30", FALLBACK_TIMEZONE],
      ["-04:00", FALLBACK_TIMEZONE],
      ["UTC+2", FALLBACK_TIMEZONE],
      ["Etc/Unknown", FALLBACK_TIMEZONE],
      ["/America/New_York", FALLBACK_TIMEZONE],
      ["../UTC", FALLBACK_TIMEZONE],
      ["UTC\0", FALLBACK_TIMEZONE],
      [" America/New_York", FALLBACK_TIMEZONE],
      ["As\u0131a/Tokyo", FALLBACK_TIMEZONE],
      ["\u0130ndian/Chagos", FALLBACK_TIMEZONE],
      ["", FALLBACK_TIMEZONE],
      [undefined, FALLBACK_TIMEZONE],
      [null, FALLBACK_TIMEZONE],
      [42, FALLBACK_TIMEZONE],
    ]
    for (const [input, expected] of cases) {
      expect(normalizeAmbientTimeZone(input), String(input)).toBe(expected)
      expect(resolveAmbientTimeZone({ readIntlTimeZone: () => input }), String(input)).toBe(
        expected,
      )
    }
    expect(
      resolveAmbientTimeZone({
        readIntlTimeZone: () => {
          throw new Error("Intl disabled")
        },
      }),
    ).toBe(FALLBACK_TIMEZONE)
  })
})

describe("core/tz directory listing and path traversal rejection", () => {
  test("lists root and nested directories in deterministic ASCII order", () => {
    const rootFromSlash = listZoneDirectory("/")
    const rootFromEmpty = listZoneDirectory("")
    expect(rootFromSlash).toBeDefined()
    expect(rootFromEmpty).toBe(rootFromSlash)
    expect(isZoneDirectory("/")).toBe(true)
    expect(isZoneDirectory("")).toBe(true)

    const rootNames = rootFromSlash!.map((entry) => entry.name)
    expect(rootNames).toContain("America")
    expect(rootNames).toContain("Etc")
    expect(rootNames).toContain("Europe")
    expect(rootNames).toContain("UTC")
    const sortedRootNames = rootNames.toSorted(compareAscii)
    expect(rootNames).toEqual(sortedRootNames)

    const america = listZoneDirectory("America")
    expect(
      america?.some((entry) => entry.kind === ZoneEntryKind.DIRECTORY && entry.name === "Indiana"),
    ).toBe(true)
    expect(
      america?.some((entry) => entry.kind === ZoneEntryKind.FILE && entry.name === "New_York"),
    ).toBe(true)

    const indiana = listZoneDirectory("America/Indiana")
    expect(
      indiana?.some((entry) => entry.kind === ZoneEntryKind.FILE && entry.name === "Indianapolis"),
    ).toBe(true)
    expect(indiana?.every((entry) => entry.kind === ZoneEntryKind.FILE)).toBe(true)

    const etc = listZoneDirectory("Etc")
    expect(etc?.some((entry) => entry.kind === ZoneEntryKind.FILE && entry.name === "UTC")).toBe(
      true,
    )
    expect(etc?.some((entry) => entry.kind === ZoneEntryKind.FILE && entry.name === "GMT+5")).toBe(
      true,
    )
    expect(etc?.some((entry) => entry.kind === ZoneEntryKind.FILE && entry.name === "GMT-5")).toBe(
      true,
    )

    const europe = listZoneDirectory("Europe")
    expect(
      europe?.some((entry) => entry.kind === ZoneEntryKind.FILE && entry.name === "Dublin"),
    ).toBe(true)
    expect(
      europe?.some((entry) => entry.kind === ZoneEntryKind.FILE && entry.name === "London"),
    ).toBe(true)

    const child = lookupZoneChild("America", "New_York")
    expect(child?.kind).toBe(ZoneEntryKind.FILE)
    const dirChild = lookupZoneChild("America", "Indiana")
    expect(dirChild?.kind).toBe(ZoneEntryKind.DIRECTORY)
    expect(lookupZonePath("/")?.kind).toBe(ZoneEntryKind.DIRECTORY)
    expect(lookupZonePath("America/Indiana")?.kind).toBe(ZoneEntryKind.DIRECTORY)
    expect(lookupZonePath("America/New_York")?.kind).toBe(ZoneEntryKind.FILE)
  })

  test("rejects non-existent dirs, file paths, wrong case, traversal, leading /, and NUL bytes", () => {
    const rejectedDirs = [
      "NonExistent",
      "America/NonExistent",
      "america",
      "EUROPE",
      "America/indiana",
      "UTC",
      "America/New_York",
      "..",
      "../etc",
      "America/..",
      "America/../Europe",
      "America/.",
      ".",
      "/America",
      "/Etc",
      "/Europe",
      "//",
      "America/",
      "America//Indiana",
      "America\0",
      "\0",
      "America/Indiana\0",
    ]
    for (const badDir of rejectedDirs) {
      expect(listZoneDirectory(badDir), badDir).toBeUndefined()
      expect(isZoneDirectory(badDir), badDir).toBe(false)
    }

    const rejectedChildren = ["", ".", "..", "New_York/extra", "New_York\0", "new_york"]
    for (const badChild of rejectedChildren) {
      expect(lookupZoneChild("America", badChild), badChild).toBeUndefined()
    }
    expect(lookupZonePath("/America")).toBeUndefined()
    expect(lookupZonePath("../UTC")).toBeUndefined()
    expect(lookupZonePath("America/New_York\0")).toBeUndefined()
  })
})

describe("core/tz lazy blob loading semantics", () => {
  test("coalesces concurrent first loads and retries cleanly after a failed load", async () => {
    const realBlobs: TzBlobsModule = await import("../core/tz/blobs.js")

    let callCount = 0
    let releaseDeferred: (() => void) | undefined
    const deferred = new Promise<void>((resolveReady) => {
      releaseDeferred = resolveReady
    })
    const coalescedStore: TzBlobStore = createTzBlobStore(async () => {
      callCount += 1
      await deferred
      return realBlobs
    })

    expect(coalescedStore.isLoaded()).toBe(false)
    // Invalid lookup must not trigger blob import.
    expect(await coalescedStore.readZone("america/new_york")).toBeUndefined()
    expect(callCount).toBe(0)
    expect(coalescedStore.isLoaded()).toBe(false)

    const pendingReads = Promise.all([
      coalescedStore.readZone("UTC"),
      coalescedStore.readZone("Europe/Dublin"),
      coalescedStore.readZone("America/New_York"),
      coalescedStore.loadArchive(),
    ])
    releaseDeferred!()
    const [utc, dublin, nyc, archive] = await pendingReads

    expect(callCount).toBe(1)
    expect(coalescedStore.isLoaded()).toBe(true)
    expect(utc?.byteLength).toBe(lookupZoneEntry("UTC")!.byteLength)
    expect(dublin?.byteLength).toBe(lookupZoneEntry("Europe/Dublin")!.byteLength)
    expect(nyc?.byteLength).toBe(lookupZoneEntry("America/New_York")!.byteLength)
    expect(archive.byteLength).toBe(TZ_ARCHIVE_RAW_BYTES)

    // Failed load must NOT poison the store; subsequent retry succeeds.
    let retryAttempts = 0
    const retryStore = createTzBlobStore(async () => {
      retryAttempts += 1
      if (retryAttempts === 1) throw new Error("simulated network chunk failure")
      return realBlobs
    })

    await expect(retryStore.readZone("UTC")).rejects.toThrow("simulated network chunk failure")
    expect(retryAttempts).toBe(1)
    expect(retryStore.isLoaded()).toBe(false)

    const recovered = await retryStore.readZone("UTC")
    expect(retryAttempts).toBe(2)
    expect(retryStore.isLoaded()).toBe(true)
    expect(recovered?.byteLength).toBe(lookupZoneEntry("UTC")!.byteLength)

    // Corrupt length metadata rejects and leaves store unloaded for retry.
    const corruptStore = createTzBlobStore(async () => ({
      TZ_BLOBS_RAW_BYTES: TZ_ARCHIVE_RAW_BYTES - 1,
      TZ_BLOBS_GZIP_BASE64: realBlobs.TZ_BLOBS_GZIP_BASE64,
    }))
    await expect(corruptStore.loadArchive()).rejects.toThrow("length mismatch")
    expect(corruptStore.isLoaded()).toBe(false)
  })
})

describe("core/tz binary TZif v2/v3 accuracy and edge zones", () => {
  test("verifies negative DST, special offsets, v3 footers, links, and mutation safety", async () => {
    const dublinBytes = await readZoneTzif("Europe/Dublin")
    expect(dublinBytes).toBeDefined()
    const dublin = parseTzif(dublinBytes!)
    expect(dublin.version).toBe(VERSION_TWO)
    expect(dublin.footer).toBe("IST-1GMT0,M10.5.0,M3.5.0/1")
    expect(
      dublin.types.some((t) => t.utoff === SECONDS_PER_HOUR && t.isdst === 0 && t.abbrev === "IST"),
    ).toBe(true)
    expect(dublin.types.some((t) => t.utoff === 0 && t.isdst === 1 && t.abbrev === "GMT")).toBe(
      true,
    )
    expect(await readZoneTzif("Eire")).toEqual(dublinBytes)

    // Africa/Casablanca 2018-10-28 02:00 UTC same-offset legal DST -> standard transition.
    const casablanca = parseTzif((await readZoneTzif("Africa/Casablanca"))!)
    expect(casablanca.version).toBe(VERSION_TWO)
    const casablancaOct2018 = BigInt(Date.UTC(2018, 9, 28, 2, 0, 0) / 1000)
    const casablancaIndex = casablanca.transitions.findIndex((t) => t.time === casablancaOct2018)
    expect(casablancaIndex).toBeGreaterThan(0)
    const beforeCasablanca = casablanca.transitions[casablancaIndex - 1]!
    const atCasablanca = casablanca.transitions[casablancaIndex]!
    expect(beforeCasablanca.type.utoff).toBe(SECONDS_PER_HOUR)
    expect(beforeCasablanca.type.isdst).toBe(1)
    expect(atCasablanca.type.utoff).toBe(SECONDS_PER_HOUR)
    expect(atCasablanca.type.isdst).toBe(0)

    // Asia/Hebron: TZif v3 with 4 Ramadan transitions in 2053 and >24h footer.
    const hebron = parseTzif((await readZoneTzif("Asia/Hebron"))!)
    expect(hebron.version).toBe(VERSION_THREE)
    expect(hebron.footer).toBe("EET-2EEST,M3.4.4/50,M10.4.4/50")
    const y2053Start = BigInt(Date.UTC(2053, 0, 1) / 1000)
    const y2054Start = BigInt(Date.UTC(2054, 0, 1) / 1000)
    const hebron2053 = hebron.transitions.filter((t) => t.time >= y2053Start && t.time < y2054Start)
    expect(hebron2053.length).toBe(4)

    // Antarctica/Rothera: pre-transition type 0 is "-00" (offset 0, isdst 0), 1 transition in 1976.
    const rothera = parseTzif((await readZoneTzif("Antarctica/Rothera"))!)
    expect(rothera.version).toBe(VERSION_TWO)
    expect(rothera.transitions.length).toBe(1)
    expect(rothera.transitions[0]!.time).toBe(BigInt(Date.UTC(1976, 11, 1, 0, 0, 0) / 1000))
    expect(rothera.types[0]).toEqual({ utoff: 0, isdst: 0, abbrev: "-00" })
    expect(rothera.transitions[0]!.type).toEqual({
      utoff: -3 * SECONDS_PER_HOUR,
      isdst: 0,
      abbrev: "-03",
    })
    expect(rothera.footer).toBe("<-03>3")

    // Australia/Lord_Howe: 30-minute DST.
    const lordHowe = parseTzif((await readZoneTzif("Australia/Lord_Howe"))!)
    expect(lordHowe.footer).toBe("<+1030>-10:30<+11>-11,M10.1.0,M4.1.0")
    const lhStd = 10 * SECONDS_PER_HOUR + SECONDS_PER_HALF_HOUR
    const lhDst = 11 * SECONDS_PER_HOUR
    expect(lordHowe.types.some((t) => t.utoff === lhStd && t.isdst === 0)).toBe(true)
    expect(lordHowe.types.some((t) => t.utoff === lhDst && t.isdst === 1)).toBe(true)

    // Pacific/Chatham: 45-minute base offset.
    const chatham = parseTzif((await readZoneTzif("Pacific/Chatham"))!)
    expect(chatham.footer).toBe("<+1245>-12:45<+1345>,M9.5.0/2:45,M4.1.0/3:45")
    const chathamStd = 12 * SECONDS_PER_HOUR + SECONDS_PER_45_MIN
    const chathamDst = 13 * SECONDS_PER_HOUR + SECONDS_PER_45_MIN
    expect(chatham.types.some((t) => t.utoff === chathamStd && t.isdst === 0)).toBe(true)
    expect(chatham.types.some((t) => t.utoff === chathamDst && t.isdst === 1)).toBe(true)

    // Antarctica/Troll: slim TZif encodes the 2-hour DST rule (+00/+02) in its POSIX footer.
    const troll = parseTzif((await readZoneTzif("Antarctica/Troll"))!)
    expect(troll.version).toBe(VERSION_TWO)
    expect(troll.footer).toBe("<+00>0<+02>-2,M3.5.0/1,M10.5.0/3")
    expect(troll.types[0]).toEqual({ utoff: 0, isdst: 0, abbrev: "-00" })
    expect(troll.types.some((t) => t.utoff === 0 && t.isdst === 0 && t.abbrev === "+00")).toBe(true)

    // America/New_York, Asia/Tokyo, UTC, Etc/GMT+5, Etc/GMT-5.
    const nycBytes = (await readZoneTzif("America/New_York"))!
    expect(parseTzif(nycBytes).footer).toBe("EST5EDT,M3.2.0,M11.1.0")
    expect(await readZoneTzif("US/Eastern")).toEqual(nycBytes)

    const tokyoBytes = (await readZoneTzif("Asia/Tokyo"))!
    const tokyo = parseTzif(tokyoBytes)
    expect(tokyo.footer).toBe("JST-9")
    expect(tokyo.types.some((t) => t.utoff === 9 * SECONDS_PER_HOUR && t.isdst === 0)).toBe(true)
    expect(await readZoneTzif("Japan")).toEqual(tokyoBytes)

    const utcBytes = (await readZoneTzif("UTC"))!
    const utc = parseTzif(utcBytes)
    expect(utc.footer).toBe("UTC0")
    expect(utc.types[0]).toEqual({ utoff: 0, isdst: 0, abbrev: "UTC" })
    expect(await readZoneTzif("Etc/UTC")).toEqual(utcBytes)

    const gmtPlus5 = parseTzif((await readZoneTzif("Etc/GMT+5"))!)
    expect(gmtPlus5.footer).toBe("<-05>5")
    expect(gmtPlus5.types[0]?.utoff).toBe(-5 * SECONDS_PER_HOUR)

    const gmtMinus5 = parseTzif((await readZoneTzif("Etc/GMT-5"))!)
    expect(gmtMinus5.footer).toBe("<+05>-5")
    expect(gmtMinus5.types[0]?.utoff).toBe(5 * SECONDS_PER_HOUR)

    // Mutation of returned slice must not corrupt cached archive.
    const firstCopy = (await readZoneTzif("UTC"))!
    const savedByte = firstCopy[0]!
    firstCopy[0] = savedByte ^ 0xff
    const secondCopy = (await readZoneTzif("UTC"))!
    expect(secondCopy[0]).toBe(savedByte)
    expect(isTzBlobsLoaded()).toBe(true)
  })

  test("every indexed zone reads valid TZif v2/v3 bytes matching its entry byteLength", async () => {
    const allIds = listAllTimeZoneIds()
    expect(allIds.length).toBe(TZ_ZONE_COUNT)
    for (const zoneId of allIds) {
      const entry = lookupZoneEntry(zoneId)
      expect(entry, zoneId).toBeDefined()
      const bytes = await readZoneEntryTzif(entry!)
      expect(bytes.byteLength, zoneId).toBe(entry!.byteLength)
      expect(new TextDecoder("ascii").decode(bytes.subarray(0, 4)), zoneId).toBe("TZif")
      const version = String.fromCharCode(bytes[4]!)
      expect(version === VERSION_TWO || version === VERSION_THREE, zoneId).toBe(true)
    }
  })
})

describe("core/tz reproducibility metadata", () => {
  test("committed archive matches tzdata-version.json and reproduces cleanly when host zic matches", async () => {
    const metadata = JSON.parse(
      readFileSync(resolve(CORE_TZ_DIR, "tzdata-version.json"), "utf8"),
    ) as TzdataVersionMetadata

    expect(metadata.version).toBe(TZDATA_VERSION)
    expect(metadata.version).toBe(PINNED_TZDATA.version)
    expect(metadata.format).toBe(PINNED_TZDATA.format)
    expect(metadata.zicFlags).toEqual(PINNED_TZDATA.zicFlags)
    expect(metadata.zoneCount).toBe(TZ_ZONE_COUNT)
    expect(metadata.canonicalCount).toBe(TZ_CANONICAL_COUNT)
    expect(metadata.uniqueBlobCount).toBe(TZ_UNIQUE_BLOB_COUNT)
    expect(metadata.blobArchiveRawBytes).toBe(TZ_ARCHIVE_RAW_BYTES)

    const store = createTzBlobStore()
    const rawArchive = await store.loadArchive()
    expect(rawArchive.byteLength).toBe(metadata.blobArchiveRawBytes)
    expect(sha256Hex(rawArchive)).toBe(metadata.blobArchiveSha256)
    const recompressed = deterministicGzip(rawArchive)
    expect(recompressed.byteLength).toBe(metadata.compressedArchiveBytes)
    expect(sha256Hex(recompressed)).toBe(metadata.compressedArchiveSha256)

    // When this host carries the exact pinned tzdata.zi, verify live zic recompilation matches byte-for-byte.
    if (!existsSync(DEFAULT_TZDATA_ZI_PATH)) return
    const hostZiSha = sha256Hex(readFileSync(DEFAULT_TZDATA_ZI_PATH, "utf8"))
    if (hostZiSha !== PINNED_TZDATA.tzdataZiSha256) return
    const rebuilt = compileTzdbFromZi(DEFAULT_TZDATA_ZI_PATH)
    expect(rebuilt.rawArchive).toEqual(rawArchive)
    expect(rebuilt.indexDataSource).toBe(
      readFileSync(resolve(CORE_TZ_DIR, "index-data.ts"), "utf8"),
    )
    expect(rebuilt.blobsSource).toBe(readFileSync(resolve(CORE_TZ_DIR, "blobs.ts"), "utf8"))
    expect(rebuilt.versionJson).toBe(
      readFileSync(resolve(CORE_TZ_DIR, "tzdata-version.json"), "utf8"),
    )
  })
})
