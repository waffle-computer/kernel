/** Where the runtime's files are, for a page anywhere in its site. */
import { expect, test } from "bun:test"
import { sourcesOf } from "../../../kernel/page/sources.ts"

const ORIGIN = "https://site.example"
const PAGE = { address: `${ORIGIN}/apps/one/index.html?tab=2#top`, origin: ORIGIN }
const at = (folder?: string | URL) => sourcesOf(folder, {}, PAGE)

test("without a folder an app's bundler has the files, and there is no list of programs", () => {
  const { forkTool, core, laneCore, manifest, admission, folder } = at()
  expect(forkTool()).toBe(import.meta.resolve("../../../interrupt/wafflify.wasm"))
  expect(core()).toBe(import.meta.resolve("../../../kernel/core/kernel.wasm"))
  expect(laneCore()).toBe(import.meta.resolve("../../../kernel/core/kernel-lanes.wasm"))
  expect([manifest, admission, folder]).toEqual([undefined, undefined, undefined])
  // One that has begun early is found by its source.
  expect(at().program).toBe(at().program)
  expect(at().disk).toBe(at().disk)
})
test("a folder has all of them, with these names", () => {
  const { forkTool, core, laneCore, ...others } = at("/")
  expect(core()).toBe(`${ORIGIN}/kernel.wasm`)
  expect(laneCore()).toBe(`${ORIGIN}/kernel-lanes.wasm`)
  expect(forkTool()).toBe(`${ORIGIN}/wafflify.wasm`)
  expect(others).toEqual({
    program: `${ORIGIN}/worker.js`,
    lanes: `${ORIGIN}/lane-worker.js`,
    runner: `${ORIGIN}/runner.js`,
    disk: `${ORIGIN}/disk-worker.js`,
    display: `${ORIGIN}/display-worker.js`,
    admission: `${ORIGIN}/admission-worker.js`,
    folder: `${ORIGIN}/`,
    manifest: `${ORIGIN}/programs/manifest.json`,
  })
})
test.each([
  ["./runtime/", "/apps/one/runtime/"],
  // Whoever leaves out the slash means the folder too.
  ["./runtime", "/apps/one/runtime/"],
  ["../shared/", "/apps/shared/"],
  ["/runtime/", "/runtime/"],
  [".", "/apps/one/"],
  [`${ORIGIN}/runtime/`, "/runtime/"],
  [new URL("./runtime/", `${ORIGIN}/assets/app.js`), "/assets/runtime/"],
  ["./runtime/?v=3#x", "/apps/one/runtime/"],
])("%s is a folder as seen from the page", (folder, path) => {
  const { program, manifest } = at(folder)
  expect([program, manifest]).toEqual([
    `${ORIGIN}${path}worker.js`,
    `${ORIGIN}${path}programs/manifest.json`,
  ])
})
test("a Worker that the page names comes from there, and the others from the folder", () => {
  const runner = (): Worker => new Worker("")
  const mine = { program: "/mine.js", runner, display: "/display.js" }
  const sources = sourcesOf("./runtime/", mine, PAGE)
  expect(sources).toMatchObject(mine)
  expect(sources.disk).toBe(`${ORIGIN}/apps/one/runtime/disk-worker.js`)
})
test.each(["https://cdn.example/runtime/", "//cdn.example/", "http://site.example/", "data:,x"])(
  "a page can't start Workers from %s, and hears that at once",
  (folder) => {
    expect(() => at(folder)).toThrow(
      /^files is on .*only from the page's own origin, https:\/\/site\.example$/,
    )
  },
)
