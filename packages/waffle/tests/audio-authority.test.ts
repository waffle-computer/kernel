import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { enforcedModules, scanAuthorityProject } from "../tooling/private-authority.ts"
import { AUTHORITY_SCAN_HANG_CAP_MS } from "./helpers/authority-scan-cap.ts"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

const root = resolve(import.meta.dir, "..")

describe("browser/audio private authority and bundle graph boundaries", () => {
  test(
    "scans browser/audio guest modules cleanly and catches injected violations via scanAuthorityProject",
    async () => {
      expect(enforcedModules).toContain("browser/audio/protocol.ts")
      expect(enforcedModules).toContain("browser/audio/ring.ts")
      expect(enforcedModules).toContain("browser/audio/guest.ts")
      expect(enforcedModules).toContain("browser/audio/prepare-audio.ts")

      const clean = await scanAuthorityProject(root)
      expect(clean.filter((finding) => finding.file.startsWith("browser/audio/"))).toEqual([])

      const guestPath = resolve(root, "browser/audio/guest.ts")
      const ringPath = resolve(root, "browser/audio/ring.ts")
      const guestSource = readFileSync(guestPath, "utf8")
      const ringSource = readFileSync(ringPath, "utf8")

      const badGuest = `${guestSource}\nexport function _unsafeGuestProbe(slot: GuestAudioSlot) { return Atomics.load(slot.header, 0) }\n`
      const badRing = `${ringSource}\nexport function _unsafeRingProbe(buffer: SharedArrayBuffer) { return new Int32Array(buffer, 0, 16) }\n`

      const findings = await scanAuthorityProject(root, [], false, (path) => {
        if (path === guestPath) return badGuest
        if (path === ringPath) return badRing
        return undefined
      })

      const guestHits = findings.filter(
        (finding) =>
          finding.file === "browser/audio/guest.ts" && finding.scope === "_unsafeGuestProbe",
      )
      const ringHits = findings.filter(
        (finding) =>
          finding.file === "browser/audio/ring.ts" && finding.scope === "_unsafeRingProbe",
      )
      expect(guestHits.length).toBeGreaterThan(0)
      expect(ringHits.length).toBeGreaterThan(0)
    },
    AUTHORITY_SCAN_HANG_CAP_MS,
  )

  for (const entry of ["browser/audio/guest.ts", "browser/audio/prepare-audio.ts"]) {
    test(`${entry} never reaches owner, worklet, runtime, or process supervisor (including dynamic imports)`, async () => {
      const result = await Bun.build({
        entrypoints: [fileURLToPath(new URL(`../${entry}`, import.meta.url))],
        metafile: true,
        target: "browser",
      })
      if (!result.success || !result.metafile) {
        throw new Error(result.logs.map((log) => log.message).join("\n"))
      }
      const inputs = Object.keys(result.metafile.inputs)
      expect(
        inputs.filter((path) =>
          /(?:browser\/audio\/(?:owner|worklet|mixer-engine)\.ts|\/runtime\.ts$|^runtime\.ts$|proc\/(?:supervisor|table|registry)\.ts$)/.test(
            path,
          ),
        ),
      ).toEqual([])
    })
  }

  test("browser/audio/worklet.ts stays isolated from proc/intrinsics and DOM runtime modules", async () => {
    const result = await Bun.build({
      entrypoints: [fileURLToPath(new URL("../browser/audio/worklet.ts", import.meta.url))],
      metafile: true,
      target: "browser",
    })
    if (!result.success || !result.metafile) {
      throw new Error(result.logs.map((log) => log.message).join("\n"))
    }
    const inputs = Object.keys(result.metafile.inputs)
    expect(inputs.filter((path) => /proc\/intrinsics/.test(path))).toEqual([])
    expect(inputs.filter((path) => /browser\/audio\/(?:owner|guest|ring)\.ts$/.test(path))).toEqual(
      [],
    )
  })
})
