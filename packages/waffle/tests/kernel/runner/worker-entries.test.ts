import { expect, test } from "bun:test"
import { checkWorkerEntries } from "./worker-entries.ts"

const PROGRAM = "assets/worker-program1.js"
const PROTECTION = "globalThis.TypeError=TypeError;"
function built(): Map<string, string> {
  return new Map([
    [PROGRAM, `${PROTECTION}import("./chunks/lazy.js")`],
    ["assets/worker-lanes123.js", PROTECTION],
    ["assets/worker-admit123.js", ""],
    ["assets/runner-12345678.js", ""],
    ["assets/disk-worker-12345678.js", ""],
    ["assets/service-worker-display1.js", PROTECTION],
    ["assets/service-worker-media123.js", ""],
    ["assets/adapter-12345678.js", "export default () => {}"],
  ])
}

test("the adapter keeps its export, but a Worker cannot export even an unused name", () => {
  const scripts = built()
  checkWorkerEntries(scripts)
  scripts.set(PROGRAM, "export const ops = {}")
  expect(() => checkWorkerEntries(scripts)).toThrow("exports ops")
})

test.each([
  'import "../worker-program1.js"',
  'import("/assets/worker-program1.js")',
  'export * from "../worker-program1.js"',
])("a chunk may not import a Worker even for its side effects: %s", (source) => {
  const scripts = built()
  scripts.set("assets/chunks/lazy.js", source)
  expect(() => checkWorkerEntries(scripts)).toThrow("imports Worker entry")
})

test("a Worker cannot re-export every name from a chunk", () => {
  const scripts = built()
  scripts.set(PROGRAM, 'export * from "./chunk.js"')
  scripts.set("assets/chunk.js", "export const helper = 1")
  expect(() => checkWorkerEntries(scripts)).toThrow("exports *")
})

test("a Worker keeps the line that protects a page in WebKit", () => {
  const scripts = built()
  scripts.set(PROGRAM, "TypeError")
  expect(() => checkWorkerEntries(scripts)).toThrow()
})
