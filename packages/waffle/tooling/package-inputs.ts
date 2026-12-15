import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import {
  gpuSdkBuildInputs,
  wasiLibcBuildInputs,
  waylandSdkBuildInputs,
} from "../../../tools/program-build-tools.ts"
import { readWasiLibcPin } from "../../../tools/wasi-libc-install.ts"

export { gpuSdkBuildInputs, wasiLibcBuildInputs, waylandSdkBuildInputs }

function inputPath(root: string, relativePath: string): string {
  return join(resolve(root), relativePath)
}

function assertNonEmptyInputs(root: string, inputs: readonly string[]): string {
  const packageRoot = resolve(root)
  for (const relativeInput of inputs) {
    const file = inputPath(packageRoot, relativeInput)
    if (!existsSync(file)) throw new Error(`package is missing ${relativeInput}`)
    if (readFileSync(file).length === 0) throw new Error(`${relativeInput} is empty`)
  }
  return packageRoot
}

export function assertWasiLibcBuildInputs(root: string): void {
  const packageRoot = assertNonEmptyInputs(root, wasiLibcBuildInputs)
  const builderSource = readFileSync(inputPath(packageRoot, wasiLibcBuildInputs[0]), "utf8")
  if (!builderSource.includes("wasi-libc.json")) {
    throw new Error("WASI libc builder does not reference scripts/wasi-libc.json")
  }
  if (!builderSource.includes("wasi-libc-install")) {
    throw new Error("WASI libc builder does not invoke wasi-libc-install")
  }
  readWasiLibcPin(packageRoot)
}

export function assertGpuSdkBuildInputs(root: string): void {
  const packageRoot = assertNonEmptyInputs(root, gpuSdkBuildInputs)
  const header = readFileSync(inputPath(packageRoot, "browser/gpu/upstream/webgpu.h"))
  const license = readFileSync(inputPath(packageRoot, "browser/gpu/upstream/LICENSE"))
  const stream = JSON.parse(
    readFileSync(inputPath(packageRoot, "browser/gpu/stream.json"), "utf8"),
  ) as { upstream?: { headerSha256?: unknown; licenseSha256?: unknown } }
  const headerDigest = createHash("sha256").update(header).digest("hex")
  const licenseDigest = createHash("sha256").update(license).digest("hex")
  if (stream.upstream?.headerSha256 !== headerDigest) {
    throw new Error("GPU SDK webgpu.h digest does not match browser/gpu/stream.json")
  }
  if (stream.upstream?.licenseSha256 !== licenseDigest) {
    throw new Error("GPU SDK LICENSE digest does not match browser/gpu/stream.json")
  }
}

export function assertWaylandSdkBuildInputs(root: string): void {
  const packageRoot = assertNonEmptyInputs(root, waylandSdkBuildInputs)
  const manifest = JSON.parse(
    readFileSync(inputPath(packageRoot, "tooling/program/wayland-sdk/sources.json"), "utf8"),
  ) as Record<string, { url?: unknown; sha256?: unknown } | undefined>
  for (const name of ["wayland", "wayland-protocols", "libxkbcommon"]) {
    const entry = manifest[name]
    if (typeof entry?.url !== "string" || typeof entry?.sha256 !== "string") {
      throw new Error(`Wayland SDK sources.json is missing pinned entry ${name}`)
    }
  }
}
