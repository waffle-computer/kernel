import { execFileSync } from "node:child_process"
import assert from "node:assert/strict"
import {
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { dirname, resolve } from "node:path"
import { test, type TestContext } from "node:test"
import { pathToFileURL } from "node:url"
import { writeFixtureSdk } from "./wasi-sjlj-flags-fixture.ts"
import { programToolSources } from "../packages/waffle/tooling/program-tools-package.ts"
import { programBytesIdentity, validateProgramDerivation } from "./program-derivation.ts"
import { wafflifyExecutable, wafflifyPreparation } from "./program-wafflify.ts"

// Build the native CLI before any test runs; see `wafflifyExecutable`.
wafflifyExecutable()

const header = [0, 97, 115, 109, 1, 0, 0, 0]
const named = Uint8Array.from(header.concat([5, 5, 1, 1, 1, 128, 32], [0, 5, 4, 110, 97, 109, 101]))

function sourceFixture(context: TestContext) {
  const repository = resolve(import.meta.dirname, "..")
  const parent = resolve(repository, ".build")
  mkdirSync(parent, { recursive: true })
  const root = mkdtempSync(resolve(parent, "program-staging-"))
  context.after(() => rmSync(root, { recursive: true, force: true }))
  const sources = [
    ...programToolSources.map((file) => `tools/${file}`),
    "tools/program-locales/prepare.ts",
    "tools/program-locales/selection.ts",
    "tools/program-locales/patch.ts",
    "tools/program-locales/sources.json",
    "tools/program-wafflify.ts",
    "tools/runtime-source.ts",
    "packages/coreutils/scripts/build-family.ts",
    "packages/coreutils/scripts/build-config.ts",
    "packages/coreutils/scripts/programs.ts",
    "packages/findutils/scripts/build-findutils.ts",
    "packages/findutils/scripts/xargs-source.ts",
    "packages/grep/scripts/build-grep.ts",
    "packages/sed/scripts/build-sed.ts",
    "packages/sed/scripts/build-config.ts",
    "packages/sed/scripts/sed-source.ts",
  ]
  for (const name of sources) {
    const target = resolve(root, name)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(resolve(repository, name), target, constants.COPYFILE_EXCL)
  }
  for (const name of ["packages/waffle", "crates"])
    symlinkSync(resolve(repository, name), resolve(root, name))
  execFileSync("git", ["init", "--quiet"], { cwd: root })
  execFileSync("git", ["add", "."], { cwd: root })
  execFileSync(
    "git",
    [
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--quiet",
      "-m",
      "copied staging inputs",
    ],
    { cwd: root },
  )
  return (name: string) => pathToFileURL(resolve(root, name)).href
}

function encodeU32(value: number): number[] {
  const bytes: number[] = []
  do {
    const part = value & 127
    value >>>= 7
    bytes.push(part | (value ? 128 : 0))
  } while (value)
  return bytes
}

function encodeText(value: string): number[] {
  const bytes = Array.from(new TextEncoder().encode(value))
  return encodeU32(bytes.length).concat(bytes)
}

function encodeSection(kind: number, body: number[]): number[] {
  return [kind].concat(encodeU32(body.length), body)
}

function encodeStoreBody(address: number, value: number): number[] {
  const body = [0, 0x41].concat(encodeU32(address), [0x41], encodeU32(value), [0x36, 2, 0, 0x0b])
  return encodeU32(body.length).concat(body)
}

function profileGuest(): Uint8Array {
  const names = ["_start", "record_route"]
  const imports = [1].concat(encodeText("runtime_fs"), encodeText("cwd_route"), [0, 1])
  const bodies = [[6, 0, 0x10, 0, 0x1a, 0x01, 0x0b], encodeStoreBody(0, 1)]
  const nameEntries = names.flatMap((name, index) => encodeU32(index + 1).concat(encodeText(name)))
  return Uint8Array.from(
    header.concat(
      encodeSection(1, [2, 0x60, 0, 0, 0x60, 0, 1, 0x7f]),
      encodeSection(2, imports),
      encodeSection(3, encodeU32(names.length).concat(names.map(() => 0))),
      encodeSection(5, [1, 1, 1].concat(encodeU32(4096))),
      encodeSection(7, [2].concat(encodeText("_start"), [0, 1], encodeText("memory"), [2, 0])),
      encodeSection(10, encodeU32(bodies.length).concat(...bodies)),
      encodeSection(
        0,
        encodeText("name").concat(encodeSection(1, encodeU32(names.length).concat(nameEntries))),
      ),
    ),
  )
}

function createDisassemblerStub(context: TestContext): string {
  const parent = resolve(import.meta.dirname, "../.build")
  mkdirSync(parent, { recursive: true })
  const sdk = mkdtempSync(resolve(parent, "name-section-sdk-"))
  context.after(() => rmSync(sdk, { recursive: true, force: true }))
  writeFixtureSdk(sdk)
  return sdk
}

function withDisassemblerStub(context: TestContext): void {
  const current = process.env.WASI_SDK_PATH
  if (current && existsSync(resolve(current, "bin/llvm-objdump"))) return
  const previous = process.env.WASI_SDK_PATH
  context.after(() => {
    if (previous === undefined) delete process.env.WASI_SDK_PATH
    else process.env.WASI_SDK_PATH = previous
  })
  process.env.WASI_SDK_PATH = createDisassemblerStub(context)
}

test("program staging removes the name custom section from final bytes", async (context) => {
  const fixture = sourceFixture(context)
  const sdk = createDisassemblerStub(context)
  const { stageGrep, releaseDirectory, packageRoot } = await import(
    fixture("packages/grep/scripts/build-grep.ts")
  )
  const paths = [resolve(releaseDirectory, "grep.wasm")].concat(
    ["dist", "public/programs"].map((directory) => resolve(packageRoot, directory, "grep.wasm")),
  )
  for (const path of paths) assert.equal(existsSync(path), false, `fixture would replace ${path}`)
  context.after(() => paths.forEach((path) => rmSync(path, { force: true })))
  mkdirSync(dirname(paths[0]!), { recursive: true })
  const guest = profileGuest()
  writeFileSync(paths[0]!, guest)
  stageGrep(sdk)
  for (const path of paths.slice(1))
    assert.equal(
      WebAssembly.Module.customSections(new WebAssembly.Module(readFileSync(path)), "name").length,
      0,
    )
  assert.deepEqual(readFileSync(paths[0]!), Buffer.from(guest), "compiler proof remains available")
})

test("base has no Wasm artifacts of its own to strip", () => {
  const path = new URL("../packages/base/package-artifacts.json", import.meta.url)
  const recipe: unknown = JSON.parse(readFileSync(path, "utf8"))
  assert.ok(
    recipe && typeof recipe === "object" && "files" in recipe && Array.isArray(recipe.files),
  )
  assert.equal(
    recipe.files.some((file: unknown) => typeof file === "string" && file.endsWith(".wasm")),
    false,
  )
})

function programFixture(
  context: TestContext,
  release: string,
  root: string,
  names: readonly string[],
  symbols: readonly string[] = [],
  inputBytes: Uint8Array = named,
) {
  const originals = names.map((name) => resolve(release, `${name}.wasm`))
  const staged = names.flatMap((name) =>
    ["dist", "public/programs"].map((directory) => resolve(root, directory, `${name}.wasm`)),
  )
  const paths = originals.concat(staged)
  for (const path of paths) assert.equal(existsSync(path), false, `fixture would replace ${path}`)
  context.after(() => paths.forEach((path) => rmSync(path, { force: true })))
  for (const path of originals) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, inputBytes)
  }
  return () => {
    for (const path of originals) assert.deepEqual(readFileSync(path), Buffer.from(inputBytes))
    for (const path of staged) {
      const bytes = readFileSync(path)
      assert.equal(
        WebAssembly.Module.customSections(new WebAssembly.Module(bytes), "name").length,
        0,
      )
      const metadata = JSON.parse(readFileSync(path.replace(/\.wasm$/, "-program.json"), "utf8"))
      const sidecar = path.replace(/\.wasm$/, "-symbols.json")
      const opted = symbols.includes(
        path
          .split("/")
          .at(-1)!
          .replace(/\.wasm$/, ""),
      )
      assert.equal(metadata.symbols !== undefined, opted, `${path} symbols declaration`)
      assert.equal(existsSync(sidecar), opted, `${path} symbols sidecar`)
      validateProgramDerivation(
        metadata,
        bytes,
        undefined,
        opted ? readFileSync(sidecar) : undefined,
        wafflifyPreparation,
      )
      assert.deepEqual(metadata.input, programBytesIdentity(inputBytes))
    }
  }
}

test("coreutils staging finalizes ls and echo after retaining their compiler proof", async (context) => {
  const fixture = sourceFixture(context)
  const sdk = createDisassemblerStub(context)
  const { stageFamilyPrograms } = await import(
    fixture("packages/coreutils/scripts/build-family.ts")
  )
  const config = await import(fixture("packages/coreutils/scripts/build-config.ts"))
  const names = ["ls", "echo"]
  const check = programFixture(
    context,
    config.releaseDirectory,
    config.packageRoot,
    names,
    ["echo"],
    profileGuest(),
  )
  stageFamilyPrograms(names, { sdk })
  check()
})

test("findutils staging finalizes both find and xargs", async (context) => {
  withDisassemblerStub(context)
  const fixture = sourceFixture(context)
  const config = await import(fixture("packages/findutils/scripts/build-findutils.ts"))
  const check = programFixture(
    context,
    config.releaseDirectory,
    config.packageRoot,
    config.programNames,
    [],
    profileGuest(),
  )
  config.stageFindutils()
  check()
})

test("sed staging finalizes the same bytes for package and direct URL consumers", async (context) => {
  withDisassemblerStub(context)
  const fixture = sourceFixture(context)
  const { stageSed } = await import(fixture("packages/sed/scripts/build-sed.ts"))
  const config = await import(fixture("packages/sed/scripts/build-config.ts"))
  const check = programFixture(
    context,
    config.releaseDirectory,
    config.packageRoot,
    ["sed"],
    [],
    profileGuest(),
  )
  stageSed()
  check()
})
