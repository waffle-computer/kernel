import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  assertSamePackagePayload,
  npmArchiveFilename,
  npmArchiveUrl,
  npmRegistry,
  readObject,
  retainPack,
  sha256,
} from "./npm-release-archive.ts"

test("npmArchiveFilename and npmArchiveUrl enforce canonical Waffle package names and stable versions", () => {
  expect(npmArchiveFilename("@waffle-os/runtime", "0.0.183")).toBe("runtime-0.0.183.tgz")
  expect(npmArchiveUrl("@waffle-os/relay", "0.0.183")).toBe(
    `${npmRegistry}/@waffle-os/relay/-/relay-0.0.183.tgz`,
  )
  for (const [name, version] of [
    ["@other/runtime", "0.0.183"],
    ["@waffle-os/runtime", "0.0.183-beta.1"],
    ["@waffle-os/Runtime", "0.0.183"],
  ] as const) {
    expect(() => npmArchiveFilename(name, version)).toThrow()
  }
})

test("readObject parses JSON objects and rejects non-objects", () => {
  expect(readObject('{"ok":true}', "fixture")).toEqual({ ok: true })
  for (const invalid of ["[]", '"text"', "null", "123"]) {
    expect(() => readObject(invalid, "fixture")).toThrow(/fixture/)
  }
})

test("assertSamePackagePayload verifies file parity while allowing stamped package.json", () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-archive-payload-"))
  try {
    const left = join(scratch, "left")
    const right = join(scratch, "right")
    mkdirSync(join(left, "dist"), { recursive: true })
    mkdirSync(join(right, "dist"), { recursive: true })
    writeFileSync(join(left, "package.json"), '{"name":"a"}\n')
    writeFileSync(join(right, "package.json"), '{"name":"a","gitHead":"abc"}\n')
    writeFileSync(join(left, "dist/index.js"), "export const v = 1;\n")
    writeFileSync(join(right, "dist/index.js"), "export const v = 1;\n")
    assertSamePackagePayload(left, right, "fixture")

    writeFileSync(join(right, "dist/index.js"), "export const v = 2;\n")
    expect(() => assertSamePackagePayload(left, right, "fixture")).toThrow(
      /packed file differs: dist\/index\.js/,
    )

    writeFileSync(join(right, "dist/index.js"), "export const v = 1;\n")
    writeFileSync(join(right, "dist/extra.js"), "export {};\n")
    expect(() => assertSamePackagePayload(left, right, "fixture")).toThrow(
      /packed file list differs/,
    )
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test("retainPack commits atomically, refuses non-empty outputs, and cleans up on error", () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-retain-pack-"))
  try {
    const output = join(scratch, "out")
    const digest = retainPack(output, (stage) => {
      writeFileSync(join(stage, "receipt.json"), '{"ok":true}\n')
      return sha256('{"ok":true}\n')
    })
    expect(existsSync(join(output, "receipt.json"))).toBe(true)
    expect(digest).toHaveLength(64)
    expect(() => retainPack(output, () => {})).toThrow(/Pack output must be new or empty/)

    const failed = join(scratch, "failed")
    expect(() =>
      retainPack(failed, (stage) => {
        writeFileSync(join(stage, "partial.txt"), "incomplete")
        throw new Error("boom")
      }),
    ).toThrow("boom")
    expect(existsSync(failed)).toBe(false)
    expect(readdirSync(scratch)).toEqual(["out"])
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})
