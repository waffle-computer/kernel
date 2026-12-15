import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs"
import { basename, dirname, join } from "node:path"

export const npmRegistry = "https://registry.npmjs.org"
export const npmReleaseTimeout = 120_000

export function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex")
}

export function readObject(contents: string, label: string): Record<string, unknown> {
  const value: unknown = JSON.parse(contents)
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value), label)
  return value as Record<string, unknown>
}

export function readPackedManifest(archive: string): string {
  return execFileSync("tar", ["-xOzf", archive, "package/package.json"], {
    encoding: "utf8",
    timeout: npmReleaseTimeout,
  })
}

export function extractPackage(archive: string, directory: string): string {
  mkdirSync(directory)
  execFileSync("tar", ["-xzf", archive, "-C", directory], { timeout: npmReleaseTimeout })
  return join(directory, "package")
}

function listPackageFiles(root: string, prefix = ""): string[] {
  return readdirSync(join(root, prefix), { withFileTypes: true }).flatMap((entry) => {
    const path = join(prefix, entry.name)
    return entry.isDirectory() ? listPackageFiles(root, path) : [path]
  })
}

export function assertSamePackagePayload(
  left: string,
  right: string,
  label: string,
  mayOmit?: (path: string) => boolean,
): void {
  const packed = listPackageFiles(right).toSorted()
  const packedPaths = new Set(packed)
  const files = listPackageFiles(left)
    .filter((path) => packedPaths.has(path) || !mayOmit?.(path))
    .sort()
  assert.deepEqual(packed, files, `${label}: packed file list differs`)
  for (const file of files) {
    if (file === "package.json") continue
    const same = readFileSync(join(left, file)).equals(readFileSync(join(right, file)))
    assert.ok(same, `${label}: packed file differs: ${file}`)
  }
}

export function npmArchiveFilename(name: string, version: string): string {
  assert.match(name, /^@waffle-os\/[a-z0-9-]+$/)
  assert.match(version, /^\d+\.\d+\.\d+$/)
  return `${name.split("/")[1]}-${version}.tgz`
}

export function npmArchiveUrl(name: string, version: string): string {
  return `${npmRegistry}/${name}/-/${npmArchiveFilename(name, version)}`
}

export function npmPack(directory: string, output: string, filename: string): string {
  const packed = execFileSync(
    "npm",
    ["pack", "--ignore-scripts", "--workspaces=false", "--pack-destination", output],
    {
      cwd: directory,
      encoding: "utf8",
      timeout: npmReleaseTimeout,
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).trim()
  assert.equal(packed, filename, "Unexpected npm pack filename")
  return join(output, packed)
}

export function retainPack<T>(destination: string, build: (stage: string) => T): T {
  assert.ok(
    !existsSync(destination) || readdirSync(destination).length === 0,
    `Pack output must be new or empty: ${destination}`,
  )
  const parent = dirname(destination)
  mkdirSync(parent, { recursive: true })
  const stage = mkdtempSync(join(parent, `.${basename(destination)}-`))
  try {
    const result = build(stage)
    renameSync(stage, destination)
    return result
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}
