import { expect, test } from "bun:test"
import { SourceMap } from "node:module"
import { restoreNames, type NameTable, type SourceMaps } from "../scripts/stack-names.ts"

const table: NameTable = {
  "vfs/kernel.ts": { $a: "waiters", $b: "wake" },
  "browser/worker.ts": { $a: "scope" },
}
const noMaps: SourceMaps = []
const installed = "node_modules/@waffle-os/runtime"

test("names a frame's members from the file the frame is in", () => {
  const trace = [
    "TypeError: this.$a is not a function",
    `    at Kernel.$b (file:///app/${installed}/dist/vfs/kernel.js:12:34)`,
    `    at async Scope.$a [as $a] (/app/${installed}/browser/worker.ts:5:1)`,
    "    at main (/app/src/$a.js:1:1)",
  ].join("\n")
  expect(restoreNames(trace, table, noMaps)).toBe(
    [
      "TypeError: this.waiters is not a function",
      `    at Kernel.wake (file:///app/${installed}/dist/vfs/kernel.js:12:34)`,
      `    at async Scope.scope [as scope] (/app/${installed}/browser/worker.ts:5:1)`,
      "    at main (/app/src/$a.js:1:1)",
    ].join("\n"),
  )
})

test("reads Firefox and Safari frames", () => {
  const url = `http://localhost:5173/${installed}/vfs/kernel.ts?v=1f`
  expect(restoreNames(`$b@${url}:12:34`, table, noMaps)).toBe(`wake@${url}:12:34`)
  expect(restoreNames(`async*$b/<@${url}:1:2`, table, noMaps)).toBe(`async*wake/<@${url}:1:2`)
})

test("leaves names it cannot place", () => {
  const trace = `$c@/app/${installed}/vfs/kernel.ts:1:1\n$a@/app/other.js:1:1\nno frame $a`
  expect(restoreNames(trace, table, noMaps)).toBe(trace)
})

/** A map from every position of one file to the same position of another. */
const mapTo = (source: string) =>
  new SourceMap({
    file: "",
    version: 3,
    sources: [source],
    sourcesContent: [],
    names: [],
    mappings: "AAAA",
    sourceRoot: "",
  })

test("finds the map of the file a frame names, not of another with the same name", () => {
  const maps: SourceMaps = [
    { path: "/build/app/index.js", map: mapTo("vfs/kernel.ts") },
    { path: "/build/worker/index.js", map: mapTo("browser/worker.ts") },
  ]
  const restored = restoreNames(
    "at Client.$a (https://host/app/index.js?v=1:1:1)\nat Worker.$a (/worker/index.js:1:1)",
    table,
    maps,
  )
  expect(restored).toBe(
    "at Client.waiters (vfs/kernel.ts:1:1)\nat Worker.scope (browser/worker.ts:1:1)",
  )
})

test("leaves a frame alone when more than one map fits it", () => {
  const maps: SourceMaps = [
    { path: "/build/app/index.js", map: mapTo("vfs/kernel.ts") },
    { path: "/build/worker/index.js", map: mapTo("browser/worker.ts") },
  ]
  const trace = "at Client.$a (https://host/assets/index.js:1:1)"
  expect(restoreNames(trace, { ...table, "index.ts": { $a: "wrong" } }, maps)).toBe(trace)
})
