import { expect, test } from "bun:test"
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
