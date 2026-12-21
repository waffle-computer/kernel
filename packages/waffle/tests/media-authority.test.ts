import { fileURLToPath } from "node:url"
import { resolve } from "node:path"
import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { importsMedia, prepareMedia } from "../browser/media/prepare-media.js"
import { MEDIA_ERRNO } from "../browser/media/protocol.js"
import { buildMediaImportingWasm } from "./helpers/media-wasm.js"
import { enforcedModules, scanAuthorityProject } from "../tooling/private-authority.ts"
import { AUTHORITY_SCAN_HANG_CAP_MS } from "./helpers/authority-scan-cap.ts"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

const root = resolve(import.meta.dir, "..")

/** Minimal valid Wasm module with zero imports. */
const EMPTY_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])

describe("browser/media private authority and bundle isolation", () => {
  test(
    "private-authority enforces browser/media guest modules and catches injected violations",
    async () => {
      expect(enforcedModules).toContain("browser/media/protocol.ts")
      expect(enforcedModules).toContain("browser/media/arena.ts")
      expect(enforcedModules).toContain("browser/media/guest.ts")
      expect(enforcedModules).toContain("browser/media/prepare-media.ts")

      const clean = await scanAuthorityProject(root)
      expect(clean.filter((f) => f.file.startsWith("browser/media/"))).toEqual([])

      // Negative scan fixture: inject a mutable builtin violation into browser/media/guest.ts
      // and browser/media/arena.ts via readFile overlay and prove scanAuthorityProject catches both.
      const guestPath = resolve(root, "browser/media/guest.ts")
      const arenaPath = resolve(root, "browser/media/arena.ts")
      const guestSource = await Bun.file(guestPath).text()
      const arenaSource = await Bun.file(arenaPath).text()
      const poisonedGuest = `${guestSource}\nexport function __badGuest(conn: MediaConnection) { return Atomics.load(new Int32Array(conn.revocation), 0) }\n`
      const poisonedArena = `${arenaSource}\nexport function __badArena(sab: SharedArrayBuffer) { return new Int32Array(sab) }\n`

      const findings = await scanAuthorityProject(root, [], false, (path) => {
        if (path === guestPath) return poisonedGuest
        if (path === arenaPath) return poisonedArena
        return undefined
      })
      const guestFindings = findings.filter((f) => f.file === "browser/media/guest.ts")
      const arenaFindings = findings.filter((f) => f.file === "browser/media/arena.ts")
      expect(guestFindings.length).toBeGreaterThan(0)
      expect(arenaFindings.length).toBeGreaterThan(0)
    },
    AUTHORITY_SCAN_HANG_CAP_MS,
  )

  for (const entry of ["browser/media/guest.ts", "browser/media/prepare-media.ts"]) {
    test(`${entry} never reaches owner, service, codecs, slots, or runtime (including dynamic imports)`, async () => {
      const result = await Bun.build({
        entrypoints: [fileURLToPath(new URL(`../${entry}`, import.meta.url))],
        metafile: true,
        target: "browser",
      })
      if (!result.success || !result.metafile)
        throw new Error(result.logs.map((log) => log.message).join("\n"))
      const inputs = Object.keys(result.metafile.inputs)
      const forbidden = inputs.filter((path) =>
        /(?:^|\/)(?:runtime\.ts|browser\/media\/(?:owner|service|service-bootstrap|service-codec-ops|service-uploads|service-worker|worker-entry|codecs|slots|credit|wire)\.ts|browser\/display\/(?:owner|service-readers)\.ts|browser\/gpu\/access\.ts)$/.test(
          path,
        ),
      )
      expect(forbidden).toEqual([])
    })
  }

  for (const entry of ["browser/media/service-worker.ts", "browser/media/worker-entry.ts"]) {
    test(`${entry} reaches media service without pulling in process supervisor or runtime`, async () => {
      const result = await Bun.build({
        entrypoints: [fileURLToPath(new URL(`../${entry}`, import.meta.url))],
        metafile: true,
        target: "browser",
      })
      if (!result.success || !result.metafile)
        throw new Error(result.logs.map((log) => log.message).join("\n"))
      const inputs = Object.keys(result.metafile.inputs)
      expect(inputs.some((path) => path.endsWith("browser/media/service.ts"))).toBe(true)
      expect(inputs.some((path) => path.endsWith("browser/media/codecs.ts"))).toBe(true)
      expect(inputs.some((path) => path.endsWith("browser/media/slots.ts"))).toBe(true)
      expect(
        inputs.filter((path) =>
          /(?:^|\/)(?:runtime\.ts|proc\/(?:supervisor|table|registry)\.ts)$/.test(path),
        ),
      ).toEqual([])
    })
  }

  test("prepareMedia returns undefined without imports/grant and binds ABSENT_REGISTRY (-ENODEV) without grant", async () => {
    const emptyModule = await WebAssembly.compile(EMPTY_WASM)
    expect(importsMedia(emptyModule)).toBe(false)
    const mem = new WebAssembly.Memory({ initial: 1 })
    const none = await prepareMedia(
      { module: emptyModule },
      () => mem,
      () => {},
    )
    expect(none).toBeUndefined()

    const mediaModule = await WebAssembly.compile(buildMediaImportingWasm())
    expect(importsMedia(mediaModule)).toBe(true)
    const absent = await prepareMedia(
      { module: mediaModule },
      () => mem,
      () => {},
    )
    expect(absent).toBeDefined()
    const mod = absent!.imports.runtime_media as Record<string, (...args: never[]) => number>
    expect(mod.open!(0 as never, 0 as never)).toBe(MEDIA_ERRNO.nodev)
    expect(mod.close!(1 as never)).toBe(MEDIA_ERRNO.badf)
    expect(mod.append!(1 as never, 0 as never, 0 as never)).toBe(MEDIA_ERRNO.badf)
    expect(mod.arena_write!(1 as never, 0 as never, 0 as never, 0 as never)).toBe(MEDIA_ERRNO.badf)
    expect(mod.arena_read!(1 as never, 0 as never, 0 as never, 0 as never)).toBe(MEDIA_ERRNO.badf)
    expect(mod.completions!(1 as never, 0 as never, 64 as never, 0n as never, 128 as never)).toBe(
      MEDIA_ERRNO.badf,
    )
    absent!.detach()
    absent!.dispose()
  })
})
