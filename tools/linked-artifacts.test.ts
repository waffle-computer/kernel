import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { test } from "node:test"
import { buildLinkedImports, kernelLinkedImports, linkedImports } from "./linked-imports.ts"
import { cachedFixtureFiles } from "../packages/waffle/tooling/libc/fixtures.ts"
import {
  KERNEL_LINKED_ARTIFACTS,
  LINKED_ARTIFACTS,
  libcFixtureRoute,
  verifyLinkedInventoryArtifacts,
  verifyProgramImports,
  type LinkedRoute,
} from "./linked-artifacts.ts"

test("each cached guest has one linked artifact contract", () => {
  assert.equal(new Set(LINKED_ARTIFACTS.map((route) => route.id)).size, LINKED_ARTIFACTS.length)
  assert.ok(KERNEL_LINKED_ARTIFACTS.every((route) => route.packageName === "waffle"))
  for (const file of cachedFixtureFiles())
    if (file.endsWith(".wasm")) {
      libcFixtureRoute(file)
      assert.ok(kernelLinkedImports.has(basename(file, ".wasm")), file)
    }
  assert.throws(() => libcFixtureRoute("unknown.wasm"))
  assert.throws(
    () => verifyLinkedInventoryArtifacts([{ routeId: "unknown", wasmPath: "unused" }]),
    /unknown linked artifact/,
  )
})

test("parameterized route and import tables verify custom programs without global routes", () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-linked-artifacts-"))
  try {
    const emptyWasm = join(scratch, "custom.wasm")
    writeFileSync(emptyWasm, Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0))
    const customRoutes: readonly LinkedRoute[] = [
      { id: "custom-route", packageName: "custom", commands: ["custom"] },
    ]
    const customImports = buildLinkedImports([[["custom-route/custom"], {}]])
    verifyProgramImports("custom", "custom", emptyWasm, undefined, {
      routes: customRoutes,
      imports: customImports,
    })
    assert.throws(
      () =>
        verifyLinkedInventoryArtifacts([{ routeId: "awk-onetrueawk-c", wasmPath: emptyWasm }], {
          routes: KERNEL_LINKED_ARTIFACTS,
          imports: kernelLinkedImports,
        }),
      /unknown linked artifact/,
    )
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test("every retained program route has one import set", () => {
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
