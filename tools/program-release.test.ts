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
  assert.notEqual(SMOKE_RELEASE.catalogSha256, "0".repeat(64), "Replace the placeholder digest")
  assert.ok(
    SMOKE_RELEASE.catalogUrl.startsWith("https://packages.waffleos.dev/v1/program-releases/"),
  )
})

const CATALOG = {
  schema: "waffle-program-release/7",
  tag: SMOKE_RELEASE.tag,
  assetBase: SMOKE_RELEASE.assetBase,
  runtime: { waffleHostInterface: SMOKE_RELEASE.hostInterface },
  baseFamilies: ["coreutils"],
  shellFamilies: ["coreutils", "dash"],
  families: ["coreutils", "dash", "jq"].map((name) => ({
    name,
    programs: [],
    artifacts: [],
    payloads: [],
  })),
}
/** What the reader says to this catalog with some fields changed, when its bytes are those that somebody asked for. */
function readCatalogWith(changed: object = {}) {
  const bytes = new TextEncoder().encode(JSON.stringify({ ...CATALOG, ...changed }))
  const fetchImpl = (async () => new Response(bytes)) as unknown as typeof fetch
  return fetchPinnedCatalog({ fetchImpl, sha256: sha256Hex(bytes) })
}

test("fetchPinnedCatalog takes a catalog of version 7 and refuses the version before", async () => {
  assert.deepEqual(await readCatalogWith(), CATALOG)
  await assert.rejects(readCatalogWith({ schema: "waffle-program-release/6" }), /catalog schema/)
})

for (const group of ["baseFamilies", "shellFamilies"]) {
  const noList = new RegExp(`${group} must be a list of families`)
  for (const [what, value, refusal] of [
    ["is missing", undefined, noList],
    ["is not a list", "coreutils", noList],
    ["is empty", [], noList],
    ["names an unknown family", ["coreutils", "zsh"], new RegExp(`${group} names families`)],
    ["holds something else than names", [["coreutils"]], new RegExp(`${group} names families`)],
  ] as const)
    test(`fetchPinnedCatalog refuses a catalog whose ${group} ${what}`, async () => {
      await assert.rejects(readCatalogWith({ [group]: value }), refusal)
    })
}
