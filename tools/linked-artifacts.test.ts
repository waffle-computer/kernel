import assert from "node:assert/strict"
import { test } from "node:test"
import { basename } from "node:path"
import { linkedImports } from "./linked-imports.ts"
import { cachedFixtureFiles } from "../packages/waffle/tooling/libc/fixtures.ts"
import {
  LINKED_ARTIFACTS,
  libcFixtureRoute,
  verifyLinkedInventoryArtifacts,
} from "./linked-artifacts.ts"

test("each cached guest has one linked artifact contract", () => {
  assert.equal(new Set(LINKED_ARTIFACTS.map((route) => route.id)).size, LINKED_ARTIFACTS.length)
  for (const file of cachedFixtureFiles())
    if (file.endsWith(".wasm")) {
      libcFixtureRoute(file)
      assert.ok(linkedImports.has(basename(file, ".wasm")), file)
    }
  assert.throws(() => libcFixtureRoute("unknown.wasm"))
  assert.throws(
    () => verifyLinkedInventoryArtifacts([{ routeId: "unknown", wasmPath: "unused" }]),
    /unknown linked artifact/,
  )
})

test("every shipped command has one retained import set", () => {
  for (const route of LINKED_ARTIFACTS) {
    if (route.packageName === "waffle") continue
    for (const command of route.commands) {
      const key = route.id + "/" + command
      const imports = linkedImports.get(key)
      assert.ok(imports, key)
      assert.equal(imports.filter((name) => name === "runtime_fs.cwd_route").length, 1, key)
    }
  }
})
