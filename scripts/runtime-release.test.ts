import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import relayManifest from "../packages/waffle-relay/package.json" with { type: "json" }
import { readDeterministicTarGz } from "../tools/tar-gz.ts"
import { assertSourceWaffleMetadata } from "../tools/waffle-family-metadata.ts"
import { WAFFLIFY_REVISION } from "../packages/waffle/interrupt/prepared.ts"
import runtimeManifest from "../packages/waffle/package.json" with { type: "json" }
import {
  assertWaffleFamilyManifest,
  parseHostInterface,
} from "../packages/waffle/tooling/host-interface.ts"
import { githubReleaseMissing } from "./publish-runtime.ts"

test("a versioned release retry distinguishes a missing release from an existing one", async () => {
  const tag = "@waffle-os/runtime@0.0.161"
  const context = {
    GITHUB_API_URL: "https://api.example.test",
    GITHUB_REPOSITORY: "owner/waffle",
    GITHUB_TOKEN: "test-token",
  }
  for (const status of [404, 200, 503]) {
    const result = githubReleaseMissing(tag, context, async (url, options) => {
      expect(url).toBe(
        "https://api.example.test/repos/owner/waffle/releases/tags/%40waffle-os%2Fruntime%400.0.161",
      )
      expect(new Headers(options.headers).get("Authorization")).toBe("Bearer test-token")
      return new Response("{}", { status })
    })
    if (status === 503) {
      await expect(result).rejects.toThrow("HTTP 503")
      continue
    }
    expect(await result).toBe(status === 404)
  }
})

// Release tooling reads a runtime's wafflify revision from its host interface: a new wafflify
// revision changes what the runtime loads, so the host interface and wafflify revision move together.
test("the host interface pins the wafflify revision", () => {
  expect({
    waffleHostInterface: runtimeManifest.waffleHostInterface,
    wafflifyRevision: WAFFLIFY_REVISION,
  }).toEqual({ waffleHostInterface: 8, wafflifyRevision: 5 })
})

test("parseHostInterface and assertWaffleFamilyManifest enforce positive safe integer contracts", () => {
  const provided = parseHostInterface(runtimeManifest.waffleHostInterface, "runtime")
  expect(Number(provided)).toBe(8)
  expect(
    assertWaffleFamilyManifest(
      {
        name: "waffle-child",
        waffleHostInterface: provided,
        peerDependencies: { "@waffle-os/runtime": "*" },
      },
      "fixture",
    ),
  ).toBe(provided)
  for (const invalid of [undefined, null, 0, -1, 1.5, "8", Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => parseHostInterface(invalid, "fixture")).toThrow(/positive safe integer/)
  }
})

const root = resolve(import.meta.dir, "..")

function inspectPack(directory: string, manifest: typeof runtimeManifest | typeof relayManifest) {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-release-smoke-"))
  try {
    const archive = join(scratch, "package.tgz")
    execFileSync("bun", ["pm", "pack", "--ignore-scripts", "--quiet", "--filename", archive], {
      cwd: join(root, directory),
    })
    const files = readDeterministicTarGz(readFileSync(archive), directory)
    const packed = files.get("package/package.json")
    if (!packed) throw new Error(`Missing manifest in ${directory}`)
    expect(JSON.parse(packed.toString())).toEqual(manifest)
    expect(manifest.repository.directory).toBe(directory)
    for (const path of files.keys()) {
      expect(path).toStartWith("package/")
      expect(path).not.toMatch(
        /\/(?:node_modules|\.npmrc)(?:\/|$)|^package\/tests\/|\.test\.ts$|\.pem$/,
      )
    }
    for (const path of ["package/LICENSE", "package/README.md"]) expect(files.has(path)).toBe(true)
    for (const [name, target] of Object.entries(manifest.exports)) {
      // prepare copies the program tools and generates Node entries only for the final archives.
      if (name === "./tooling") continue
      expect(files.has(join("package", target.bun)), target.bun).toBe(true)
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

test("script-disabled packs preserve the fixed pair, host interface and source exports", () => {
  expect(runtimeManifest.waffleHostInterface).toBe(assertSourceWaffleMetadata(root))
  expect(relayManifest.version).toBe(runtimeManifest.version)
  inspectPack("packages/waffle", runtimeManifest)
  inspectPack("packages/waffle-relay", {
    ...relayManifest,
    devDependencies: {
      ...relayManifest.devDependencies,
      [runtimeManifest.name]: runtimeManifest.version,
    },
  })
}, 60_000)
