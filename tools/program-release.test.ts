import assert from "node:assert/strict"
import { test } from "node:test"
import {
  fetchPinnedCatalog,
  fetchVerifiedArtifact,
  readBoundedResponse,
  sha256Hex,
  SMOKE_RELEASE,
} from "./program-release.ts"

test("fetchPinnedCatalog rejects altered catalog SHA-256 before parsing", async () => {
  const payload = new TextEncoder().encode("not even json")
  const fakeFetch = (async () => new Response(payload, { status: 200 })) as unknown as typeof fetch
  await assert.rejects(fetchPinnedCatalog({ fetchImpl: fakeFetch }), /catalog SHA-256 mismatch/)
})

test("fetchVerifiedArtifact rejects altered bytes or length", async () => {
  const good = new TextEncoder().encode("verified binary bytes")
  const goodSha = sha256Hex(good)
  const tampered = new TextEncoder().encode("tampered binary bytes")
  const fakeFetch = (async () => new Response(tampered, { status: 200 })) as unknown as typeof fetch
  await assert.rejects(
    fetchVerifiedArtifact("https://example.invalid/bin.wasm", good.byteLength, goodSha, fakeFetch),
    /SHA-256 mismatch/,
  )
  const shortFetch = (async () =>
    new Response(good.subarray(0, 4), { status: 200 })) as unknown as typeof fetch
  await assert.rejects(
    fetchVerifiedArtifact("https://example.invalid/bin.wasm", good.byteLength, goodSha, shortFetch),
    /byte length mismatch/,
  )
})

test("readBoundedResponse cancels stream once when response crosses maxBytes", async () => {
  let cancelCount = 0
  let pulls = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1
      controller.enqueue(new Uint8Array(64))
    },
    cancel() {
      cancelCount += 1
    },
  })
  const response = new Response(stream, { status: 200 })
  await assert.rejects(
    readBoundedResponse(response, 100, "smoke-stream"),
    /smoke-stream: exceeded 100 bytes/,
  )
  assert.equal(cancelCount, 1)
  assert.equal(pulls, 2)
})

test("SMOKE_RELEASE pins an exact 64-hex catalog digest on packages.waffleos.dev", () => {
  assert.match(SMOKE_RELEASE.catalogSha256, /^[0-9a-f]{64}$/)
  assert.ok(
    SMOKE_RELEASE.catalogUrl.startsWith("https://packages.waffleos.dev/v1/program-releases/"),
  )
})

test("fetchPinnedCatalog rejects a correctly hashed catalog with the old payload schema", async () => {
  const bytes = new TextEncoder().encode(
    JSON.stringify({
      schema: "waffle-program-release/4",
      tag: SMOKE_RELEASE.tag,
      assetBase: SMOKE_RELEASE.assetBase,
      runtime: { waffleHostInterface: SMOKE_RELEASE.hostInterface },
      families: [],
    }),
  )
  const fetchImpl = (async () => new Response(bytes)) as unknown as typeof fetch
  await assert.rejects(
    fetchPinnedCatalog({ fetchImpl, sha256: sha256Hex(bytes) }),
    /catalog schema/,
  )
})
