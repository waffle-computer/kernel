import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { LOCK_MODEL, lockModels } from "./single-lock-model.ts"

const at = (path: string, source: string) => lockModels(new Map([[path, source]]))
const fixture = "packages/waffle/tests/fixtures/example.ts"

test("the shared lock model is recognized as one", () => {
  const source = readFileSync(
    fileURLToPath(new URL(`../../../${LOCK_MODEL}`, import.meta.url)),
    "utf8",
  )
  expect(at(LOCK_MODEL, source).length).toBeGreaterThan(0)
})

test("a second model is found by its request rule or by its query snapshot", () => {
  const granting = `class Locks {
  private readonly held = new Map()
  request(name, options, callback) {
    if (options.ifAvailable && this.held.has(name)) return callback(null)
  }
}`
  expect(at(fixture, granting)).toEqual([`${fixture}:1`])
  const closure = `export function locks() {
  const held = []
  const waiting = []
  return { request() {}, query: async () => ({ held, pending: waiting }) }
}`
  expect(at(fixture, closure)).toEqual([`${fixture}:4`])
  const method = `const locks = {
  async query() {
    return { held: this.holders.map(info), pending: [] }
  },
}`
  expect(at("tools/waffle-sim/other.ts", method)).toEqual(["tools/waffle-sim/other.ts:3"])
})

test("stubs, wrappers, readers and the runtime's own code are not models", () => {
  const stub = `const refusing = {
  request: (name, options, callback) => Promise.resolve(callback(null)),
  query: async () => ({ held: [], pending: [] }),
}`
  const wrapper = `const slow = (locks) => ({
  query: () => locks.query(),
  request: async (name, options, run) => {
    if (options.ifAvailable) await sleep(20)
    return locks.request(name, options, run)
  },
})`
  const reader = `async function modes(locks) {
  const { held, pending } = await locks.query()
  return { held: held.map(mode), pending: pending.map(mode) }
}`
  for (const source of [stub, wrapper, reader]) expect(at(fixture, source), source).toEqual([])
  const runtime = "class Lane { request(options) { return options.ifAvailable } }"
  expect(at("packages/waffle/vfs/locks.ts", runtime)).toEqual([])
})
