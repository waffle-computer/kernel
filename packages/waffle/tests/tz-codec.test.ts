import { expect, test } from "bun:test"
import * as blobs from "../core/tz/blobs.js"
import { TIME_BYTES, TRANSITIONS, unpackTzif } from "../core/tz/codec.js"
import { TZ_BLOB_LENGTHS } from "../core/tz/index-data.js"
import { createTzBlobStore, listAllTimeZoneIds, lookupZoneEntry } from "../core/tz/index.js"
import { deterministicGzip, packTzif, sha256Hex } from "../scripts/build-tzdb.ts"

const RAW_DIGEST = "6896e0b92c85419a11a7d3a729fe0a6d816cb3d86e84bf2573deed9f2b73f02b"
const lengths = TZ_BLOB_LENGTHS.split(",").map(Number)

test("the original archive and every independently restored zone and link agree", async () => {
  const original = await createTzBlobStore().readArchiveCopy()
  expect(sha256Hex(original)).toBe(RAW_DIGEST)
  const store = createTzBlobStore()
  const ids = listAllTimeZoneIds()
  expect(ids).toHaveLength(598)
  expect(lengths).toHaveLength(345)
  for (const id of ids) {
    const entry = lookupZoneEntry(id)!
    const expected = original.subarray(entry.offset, entry.offset + entry.byteLength)
    expect(await store.readZone(id), id).toEqual(expected)
  }
  expect(await store.readArchiveCopy()).toEqual(original)
})

test("arbitrary signed 64-bit instants and literal version, type and footer bytes round-trip", async () => {
  const raw = (await createTzBlobStore().readZone("America/New_York"))!
  const view = new DataView(raw.buffer, raw.byteOffset, raw.length)
  const instants = [-(1n << 63n), -4294967297n, -1n, 0n, 123n, 4294967297n, (1n << 63n) - 1n]
  for (const [index, seconds] of instants.entries()) {
    view.setBigInt64(TRANSITIONS + index * TIME_BYTES, seconds)
  }
  const sizes = [raw.length]
  const packed = packTzif(raw, sizes)
  expect(packed).not.toEqual(raw)
  expect(raw).toEqual(unpackTzif(packed, sizes, raw.length).copy())
})

test("malformed gzip and late table damage reject all waiters before caching and allow retry", async () => {
  const raw = await createTzBlobStore().readArchiveCopy()
  const packed = packTzif(raw, lengths)
  const last = raw.length - lengths[lengths.length - 1]!
  const badCount = packed.slice()
  new DataView(badCount.buffer).setUint32(last + TRANSITIONS - 12, 0xffffffff)
  const failures = [
    new Uint8Array([0]),
    deterministicGzip(packed.subarray(1)),
    deterministicGzip(raw),
    deterministicGzip(badCount),
  ]
  for (const failure of failures) {
    let attempts = 0
    const invalid = { ...blobs, TZ_BLOBS_GZIP_BASE64: Buffer.from(failure).toString("base64") }
    const store = createTzBlobStore(async () => (++attempts === 1 ? invalid : blobs))
    const results = await Promise.allSettled([store.readZone("UTC"), store.readArchiveCopy()])
    expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"])
    expect(attempts).toBe(1)
    expect(store.isLoaded()).toBe(false)
    expect(await store.readArchiveCopy()).toEqual(raw)
    expect(attempts).toBe(2)
  }
})

test("a mismatched range cannot change another zone through the in-place decoder", async () => {
  const store = createTzBlobStore()
  const ny = lookupZoneEntry("America/New_York")!
  const tokyo = lookupZoneEntry("Asia/Tokyo")!
  await expect(store.readEntry({ ...ny, blobIndex: tokyo.blobIndex })).rejects.toThrow(RangeError)
  expect(sha256Hex(await store.readArchiveCopy())).toBe(RAW_DIGEST)
})
