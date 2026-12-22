import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import {
  assertRuntimeManifest,
  assertWaffleFamilyManifest,
  type HostInterface,
} from "../packages/waffle/tooling/host-interface.ts"
import { createStageScratch, stageRuntime } from "../packages/waffle/scripts/pack-runtime.ts"
import {
  assertSamePackagePayload,
  extractPackage,
  npmArchiveFilename,
  npmArchiveUrl,
  npmPack,
  readObject,
  readPackedManifest,
  retainPack,
  sha256,
} from "./npm-release-archive.ts"

const root = resolve(import.meta.dirname, "..")
const receiptFilename = "runtime-release.json"
const packageDirectories = { runtime: "packages/waffle", relay: "packages/waffle-relay" } as const
type PackageKind = keyof typeof packageDirectories

function run(command: string, args: string[], env: NodeJS.ProcessEnv = process.env): void {
  execFileSync(command, args, { cwd: root, env, stdio: "inherit" })
}

function git(args: string[]) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim()
}

function sourceOptions() {
  const sourceCommit = git(["rev-parse", "HEAD"])
  assert.equal(
    git([
      "status",
      "--porcelain",
      "--",
      "packages/waffle",
      "packages/waffle-relay",
      "scripts",
      "tools",
      "Cargo.lock",
      "bun.lock",
    ]),
    "",
    "Runtime pack needs clean release sources",
  )
  const runtime = sourceManifest("runtime")
  const relay = sourceManifest("relay")
  const hostInterface = assertRuntimeManifest(runtime, packageDirectories.runtime)
  assert.equal(assertWaffleFamilyManifest(relay, packageDirectories.relay), hostInterface)
  assert.equal(runtime.version, relay.version, "Runtime and relay versions differ")
  assert.ok(
    typeof runtime.version === "string" && /^\d+\.\d+\.\d+$/.test(runtime.version),
    "Expected an exact package version",
  )
  return { sourceCommit, hostInterface, version: runtime.version }
}

function sourceManifest(kind: PackageKind, ref = "HEAD") {
  const path = `${packageDirectories[kind]}/package.json`
  return readObject(git(["show", `${ref}:${path}`]), path)
}

function preparePackages(): void {
  const networkWasm = resolve(root, "packages/waffle/browser/net/network.wasm")
  if (!existsSync(networkWasm)) run("bun", ["run", "build:network"])
  const buildEnv = { ...process.env, WAFFLE_NETWORK_PREBUILT: "1" }
  run("bun", ["run", "prepare:package"], buildEnv)
  run("bun", ["run", "--cwd", "packages/waffle", "tooling/check-package-metadata.ts"], buildEnv)
  run("bun", ["run", "--cwd", "packages/waffle-relay", "build"], buildEnv)
}

function inspectPackage(
  kind: PackageKind,
  directory: string,
  source: ReturnType<typeof sourceOptions>,
) {
  const packagePath = packageDirectories[kind]
  const name = `@waffle-os/${kind}`
  const path = `${kind}/${npmArchiveFilename(name, source.version)}`
  const archivePath = join(directory, path)
  const packed = readPackedManifest(archivePath)
  const manifest = readObject(packed, archivePath)
  assert.equal(manifest.name, name, archivePath)
  assert.equal(manifest.version, source.version, archivePath)
  assert.equal(
    manifest.gitHead,
    source.sourceCommit,
    `${name}: gitHead differs from the source commit`,
  )
  const hostInterface: HostInterface =
    kind === "runtime"
      ? assertRuntimeManifest(manifest, name)
      : assertWaffleFamilyManifest(manifest, name)
  assert.equal(hostInterface, source.hostInterface, `${name}: host interface differs`)
  const bytes = readFileSync(archivePath)
  return {
    name,
    version: source.version,
    sourceCommit: source.sourceCommit,
    hostInterface,
    packagePath,
    path,
    url: npmArchiveUrl(name, source.version),
    bytes: bytes.length,
    sha256: sha256(bytes),
    packageManifestSha256: sha256(packed),
  }
}

/** The runtime's source is rewritten as it is packed. The relay ships its own build output. */
function stagePackage(kind: PackageKind, scratch: string): string {
  if (kind === "runtime") return stageRuntime(scratch).stage
  const intermediate = join(scratch, "prepared.tgz")
  execFileSync("bun", ["pm", "pack", "--ignore-scripts", "--quiet", "--filename", intermediate], {
    cwd: join(root, packageDirectories[kind]),
  })
  return extractPackage(intermediate, join(scratch, "prepared"))
}

function packPackage(
  kind: PackageKind,
  directory: string,
  source: ReturnType<typeof sourceOptions>,
) {
  const scratch = createStageScratch()
  try {
    const stage = stagePackage(kind, scratch)
    const manifestPath = join(stage, "package.json")
    const manifest = readObject(readFileSync(manifestPath, "utf8"), manifestPath)
    manifest.gitHead = source.sourceCommit
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
    const filename = npmArchiveFilename(`@waffle-os/${kind}`, source.version)
    const archive = npmPack(stage, scratch, `waffle-os-${filename}`)
    const packed = extractPackage(archive, join(scratch, "npm"))
    assertSamePackagePayload(stage, packed, kind)
    assert.deepEqual(readObject(readFileSync(join(packed, "package.json"), "utf8"), kind), manifest)
    mkdirSync(join(directory, kind))
    // The stage and the destination can be on different disks.
    copyFileSync(archive, join(directory, kind, filename))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

function createReceipt(directory: string, source: ReturnType<typeof sourceOptions>) {
  return {
    schema: "waffle-runtime-release/1",
    ...source,
    packages: [
      inspectPackage("runtime", directory, source),
      inspectPackage("relay", directory, source),
    ],
  }
}

function pack(directory: string): void {
  const source = sourceOptions()
  retainPack(directory, (stage) => {
    preparePackages()
    packPackage("runtime", stage, source)
    packPackage("relay", stage, source)
    writeFileSync(
      join(stage, receiptFilename),
      `${JSON.stringify(createReceipt(stage, source), null, 2)}\n`,
    )
  })
}

function verify(directory: string) {
  const receipt = createReceipt(directory, sourceOptions())
  assert.deepEqual(
    readObject(readFileSync(join(directory, receiptFilename), "utf8"), receiptFilename),
    receipt,
    "Retained runtime and relay archive receipt differs",
  )
  return receipt
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      "pack-dir": { type: "string" },
      "verify-dir": { type: "string" },
    },
  })
  assert.equal(
    Object.values(values).length,
    1,
    "Usage: bun scripts/publish-runtime.ts (--pack-dir DIR | --verify-dir DIR)",
  )
  if (values["pack-dir"]) pack(resolve(values["pack-dir"]))
  if (values["verify-dir"]) verify(resolve(values["verify-dir"]))
}
