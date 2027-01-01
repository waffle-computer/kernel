import { afterEach, beforeEach, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { goBuildEnvironment, GO_PIN, installGo, overlayGo, type GoPin } from "./sdk.ts"

const LIBRARY_FILE = "os/stat_wasip1.go"
const ORIGINAL = "package os\n\nconst mode = 0600\n"
const REPLACED = "package os\n\nconst mode = 0640\n"
const PATCH = `--- a/${LIBRARY_FILE}
+++ b/${LIBRARY_FILE}
@@ -1,3 +1,3 @@
 package os
 
-const mode = 0600
+const mode = 0640
`
const pin: GoPin = {
  version: "go1.99.1",
  archives: {},
  library: { [LIBRARY_FILE]: createHash("sha256").update(ORIGINAL).digest("hex") },
}

let scratch: string
let options: Parameters<typeof overlayGo>[0]

function write(path: string, text: string): string {
  const file = join(scratch, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
  return file
}

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "waffle-go-sdk-"))
  write("go/VERSION", "go1.99.1\ntime 2026-12-01T00:00:00Z\n")
  write(`go/src/${LIBRARY_FILE}`, ORIGINAL)
  const patch = write("library.patch", PATCH)
  options = { goroot: join(scratch, "go"), directory: join(scratch, "out"), pin, patch }
})
afterEach(() => rmSync(scratch, { recursive: true, force: true }))

test("the overlay replaces the pinned file and leaves the toolchain as it is", async () => {
  const { goroot, overlay } = await overlayGo(options)
  const original = join(goroot, "src", LIBRARY_FILE)
  const { Replace } = JSON.parse(readFileSync(overlay, "utf8"))
  expect(Object.keys(Replace)).toEqual([original])
  expect(readFileSync(Replace[original], "utf8")).toBe(REPLACED)
  expect(readFileSync(original, "utf8")).toBe(ORIGINAL)
  expect(await overlayGo(options)).toEqual({ goroot, overlay })
  expect(readdirSync(options.directory)).toHaveLength(1)
})

test("another version of Go is refused", async () => {
  write("go/VERSION", "go1.99.2\n")
  await expect(overlayGo(options)).rejects.toThrow(
    `Waffle's changes to Go's library are for go1.99.1, but ${options.goroot} is go1.99.2`,
  )
})

test("a folder without Go is refused", async () => {
  await expect(overlayGo({ ...options, goroot: scratch })).rejects.toThrow("has no Go toolchain")
})

test("an original with other bytes is refused, also where the patch would still fit", async () => {
  const file = write(`go/src/${LIBRARY_FILE}`, `${ORIGINAL}\nconst more = 1\n`)
  await expect(overlayGo(options)).rejects.toThrow(
    `${file} isn't the file of go1.99.1 that Waffle's changes were made for: SHA-256 `,
  )
  expect(() => readdirSync(options.directory)).toThrow()
})

test("a missing original is refused", async () => {
  rmSync(join(options.goroot, "src", LIBRARY_FILE))
  await expect(overlayGo(options)).rejects.toThrow(`${LIBRARY_FILE} is missing`)
})

test("an archive with other bytes is refused before anything is unpacked", async () => {
  const archive = write("go.tar.gz", "not Go")
  const { directory } = options
  await expect(installGo({ directory, archive })).rejects.toThrow(/isn't https:.*: SHA-256 /)
  expect(readdirSync(directory)).toEqual([])
})

test("the patch changes the pinned files and no other", () => {
  const patch = readFileSync(join(import.meta.dir, "library.patch"), "utf8")
  const changed = Array.from(patch.matchAll(/^\+\+\+ b\/(.+)$/gm), ([, path]) => path!)
  expect(changed.toSorted()).toEqual(Object.keys(GO_PIN.library).toSorted())
})

test("the environment keeps the caller's flags and refuses a second overlay", () => {
  const sdk = { goroot: "/go", overlay: "/a b/overlay.json" }
  const env = goBuildEnvironment(sdk, { GOFLAGS: "-mod=vendor", GOOS: "linux", PATH: "/bin" })
  expect(env).toMatchObject({ GOROOT: "/go", GOOS: "wasip1", GOARCH: "wasm", PATH: "/go/bin:/bin" })
  expect(env.GOFLAGS).toEndWith(' -mod=vendor "-overlay=/a b/overlay.json"')
  expect(() => goBuildEnvironment(sdk, { GOFLAGS: "-overlay=mine.json" })).toThrow("GOFLAGS")
})
