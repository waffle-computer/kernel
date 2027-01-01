/** The pinned program release: where it is, what is in it, and verified downloads. It needs no runtime. */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import type { PreparedReceipt } from "../packages/waffle/programs/index.ts"

export const SMOKE_RELEASE = {
  schema: "waffle-program-release/7",
  tag: "programs-v0.0.45",
  assetBase: "https://packages.waffleos.dev/v1/program-releases/programs-v0.0.45/",
  catalogUrl: "https://packages.waffleos.dev/v1/program-releases/programs-v0.0.45/catalog.json",
  catalogSha256: "0000000000000000000000000000000000000000000000000000000000000000",
  hostInterface: 11,
  catalogMaxBytes: 16 * 1024 * 1024,
} as const

const decoder = new TextDecoder()

export interface SmokeCatalogArtifact {
  readonly filename: string
  readonly bytes: number
  readonly sha256: string
}

export interface SmokeCatalogProgram {
  readonly id: string
  readonly path: string
  readonly aliases: readonly string[]
  readonly wasm: string
  /** The files with copies of its functions for `fork`. First the one that most forks need. None when they are inside. */
  readonly copies: readonly { readonly wasm: string }[]
  readonly prepared: PreparedReceipt
}

export interface SmokeCatalogFamily {
  readonly name: string
  readonly programs: readonly SmokeCatalogProgram[]
  readonly artifacts: readonly SmokeCatalogArtifact[]
  readonly payloads: readonly {
    readonly name: string
    readonly mountPath: string
    readonly filename: string
    readonly descriptor: {
      readonly compressedBytes: number
      readonly compressedSha256: string
      readonly payloadCount: number
    }
  }[]
}

export interface SmokeCatalog {
  readonly schema: string
  readonly tag: string
  readonly assetBase: string
  readonly runtime: { readonly waffleHostInterface: number }
  /** Names of families that belong together. A family can be in both groups. */
  readonly baseFamilies: readonly string[]
  readonly shellFamilies: readonly string[]
  readonly families: readonly SmokeCatalogFamily[]
}
/** The groups that a catalog of this version has to have. */
const FAMILY_GROUPS = ["baseFamilies", "shellFamilies"] as const

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

export async function readBoundedResponse(
  response: Response,
  maxBytes: number,
  label: string,
): Promise<Uint8Array> {
  assert.ok(response.ok && response.body, `${label}: HTTP ${response.status}`)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      total += part.value.byteLength
      if (total > maxBytes) throw new Error(`${label}: exceeded ${maxBytes} bytes`)
      chunks.push(part.value)
    }
  } catch (error) {
    await reader.cancel(error).catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

export async function fetchVerifiedArtifact(
  url: string,
  expectedBytes: number,
  expectedSha256: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Uint8Array> {
  const response = await fetchImpl(url, { redirect: "error" })
  const bytes = await readBoundedResponse(response, expectedBytes, url)
  assert.equal(bytes.byteLength, expectedBytes, `${url}: byte length mismatch`)
  assert.equal(sha256Hex(bytes), expectedSha256, `${url}: SHA-256 mismatch`)
  return bytes
}

function assertFamilyGroups(catalog: SmokeCatalog): void {
  const known = new Set<unknown>(catalog.families.map(({ name }) => name))
  for (const group of FAMILY_GROUPS) {
    const names: unknown = catalog[group]
    assert.ok(
      Array.isArray(names) && names.length > 0,
      `Catalog ${group} must be a list of families`,
    )
    const unknown = names.filter((name) => !known.has(name))
    assert.deepEqual(unknown, [], `Catalog ${group} names families that the catalog doesn't have`)
  }
}

export async function fetchPinnedCatalog(
  options: {
    readonly url?: string
    readonly sha256?: string
    readonly fetchImpl?: typeof fetch
  } = {},
): Promise<SmokeCatalog> {
  const url = options.url ?? SMOKE_RELEASE.catalogUrl
  const expectedSha256 = options.sha256 ?? SMOKE_RELEASE.catalogSha256
  const fetchImpl = options.fetchImpl ?? fetch
  const response = await fetchImpl(url, { redirect: "error" })
  const bytes = await readBoundedResponse(response, SMOKE_RELEASE.catalogMaxBytes, url)
  assert.equal(sha256Hex(bytes), expectedSha256, `${url}: catalog SHA-256 mismatch`)
  const catalog = JSON.parse(decoder.decode(bytes)) as SmokeCatalog
  assert.equal(catalog.schema, SMOKE_RELEASE.schema, "Unexpected catalog schema")
  assert.equal(catalog.tag, SMOKE_RELEASE.tag, "Unexpected catalog tag")
  assert.equal(catalog.assetBase, SMOKE_RELEASE.assetBase, "Unexpected catalog assetBase")
  assert.equal(
    catalog.runtime.waffleHostInterface,
    SMOKE_RELEASE.hostInterface,
    "Unexpected catalog host interface",
  )
  assertFamilyGroups(catalog)
  return catalog
}

export function findRequiredProgram(
  catalog: SmokeCatalog,
  familyName: string,
  programId: string,
): {
  readonly family: SmokeCatalogFamily
  readonly program: SmokeCatalogProgram
  readonly artifact: SmokeCatalogArtifact
} {
  const family = catalog.families.find((entry) => entry.name === familyName)
  assert.ok(family, `Catalog missing family ${familyName}`)
  const program = family.programs.find((entry) => entry.id === programId)
  assert.ok(program, `Catalog family ${familyName} missing program ${programId}`)
  const artifact = family.artifacts.find((entry) => entry.filename === program.wasm)
  assert.ok(artifact, `Catalog family ${familyName} missing artifact ${program.wasm}`)
  assert.equal(artifact.bytes, program.prepared.output.bytes, `${programId}: receipt byte mismatch`)
  assert.equal(
    artifact.sha256,
    program.prepared.output.sha256,
    `${programId}: receipt SHA-256 mismatch`,
  )
  return { family, program, artifact }
}
