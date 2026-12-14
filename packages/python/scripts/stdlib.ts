import assert from "node:assert/strict"
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { gunzipSync } from "node:zlib"
import { createDeterministicTarGz, type TarEntry } from "../../../tools/tar-gz.ts"
import {
  BUILD_DIRECTORY,
  BUILD_PREFIX,
  StdlibTar,
  type PythonInventory,
  type PythonStdlib,
} from "../src/stdlib-tar.ts"
import { pythonSource, regularFiles, sha256 } from "./python-source.ts"

export const pythonStartupRouteId = "python-cpython-c"
export const archiveName = "python-stdlib.tgz"
export const moduleName = "python-stdlib.ts"
export const producerAssets = [
  archiveName,
  "python.wasm",
  "python.NOTICES.txt",
  "python-licenses.json",
].sort()
export const pythonFileCount = 2650
const fileMode = 0o644

function tree(root: string, prefix: string): TarEntry[] {
  return regularFiles(root).map((name) => ({
    path: `${prefix}/${name}`,
    mode: fileMode,
    bytes: readFileSync(resolve(root, name)),
  }))
}

export function stagePythonPayload(initialLib: string, host: string, output: string) {
  const marker = readFileSync(resolve(host, "pybuilddir.txt"))
  assert.equal(marker.toString().trim(), BUILD_DIRECTORY, "Unexpected pybuilddir.txt")
  const entries = tree(initialLib, "Lib").concat(
    tree(resolve(host, BUILD_DIRECTORY), `${BUILD_PREFIX}/${BUILD_DIRECTORY}`),
    [{ path: `${BUILD_PREFIX}/pybuilddir.txt`, mode: fileMode, bytes: marker }],
  )
  const archive = createDeterministicTarGz(entries)
  assert.ok(
    archive.equals(createDeterministicTarGz(entries.reverse())),
    "Non-deterministic Python archive",
  )
  const result = decode(archive)
  assert.equal(result.files.size, entries.length)
  for (const { path, bytes } of entries) {
    const actual = result.files.get(path)
    assert.ok(actual, path)
    assert.equal(actual.length, bytes.length, path)
    assert.equal(sha256(actual), sha256(bytes), path)
  }
  writeFileSync(resolve(output, archiveName), archive, { flag: "wx" })
  return result.descriptor
}

function decode(archive: Buffer, expected?: PythonInventory, digest = sha256(archive)) {
  // The producer has no receipt yet. Its gzip trailer gives the size of this single stream.
  const tarBytes =
    expected?.tarBytes ?? archive.readUInt32LE(archive.length - Uint32Array.BYTES_PER_ELEMENT)
  const bytes = gunzipSync(archive, { maxOutputLength: tarBytes })
  const reader = new StdlibTar(expected ?? { tarBytes })
  reader.push(bytes)
  const files = reader.finish()
  const descriptor: PythonStdlib = {
    cpython: pythonSource.revision,
    argv0: pythonSource.argv0,
    sha256: digest,
    compressedBytes: archive.length,
    tarBytes,
    payloadFiles: files.size,
    payloadBytes: Array.from(files.values()).reduce((sum, file) => sum + file.length, 0),
  }
  return { files, descriptor }
}

export function validatePythonPayload(directory: string) {
  return decode(readFileSync(resolve(directory, archiveName)))
}

export function materializePythonPayload(directory: string, root: string) {
  for (const [path, bytes] of validatePythonPayload(directory).files) {
    const destination = resolve(root, path)
    mkdirSync(dirname(destination), { recursive: true })
    writeFileSync(destination, bytes, { flag: "wx" })
  }
}

export function stdlibModule(descriptor: PythonStdlib) {
  return `export const stdlib = ${JSON.stringify(descriptor, null, 2)} as const satisfies import("../src/stdlib-tar.ts").PythonStdlib\n`
}

function count(value: unknown, name: string) {
  assert.ok(typeof value === "number" && Number.isSafeInteger(value) && value >= 0, name)
  return value
}

function record(value: unknown): Record<string, unknown> {
  assert.ok(value && typeof value === "object" && !Array.isArray(value))
  return Object.fromEntries(Object.entries(value))
}

export function assertPythonProducerReceipt(directory: string, original: Buffer, staged = false) {
  const receipt = record(JSON.parse(original.toString()))
  assert.equal(receipt.cpython, pythonSource.revision)
  assert.deepEqual(receipt.source, pythonSource, "Pinned CPython source identity")
  assert.equal(receipt.startupRouteId, pythonStartupRouteId, "Python startup route identity")
  assert.equal(receipt.profile, "shared", "Python libc profile provenance")
  assert.deepEqual(receipt.appliedPatches, [], "Pinned unmodified CPython source")
  assert.equal(receipt.sourcePatch, undefined, "Legacy CPython PWD startup patch must be absent")
  assert.equal(receipt.payloadFiles, pythonFileCount, "Full unpruned CPython payload")
  const assets = record(receipt.assets)
  assert.deepEqual(Object.keys(assets).sort(), producerAssets, "Python producer asset set")
  const interpreterBytes = count(receipt.interpreterBytes, "interpreterBytes")
  const archiveBytes = count(receipt.archiveBytes, "archiveBytes")
  const inventory = {
    tarBytes: count(receipt.tarBytes, "tarBytes"),
    payloadBytes: count(receipt.payloadBytes, "payloadBytes"),
    payloadFiles: pythonFileCount,
  }
  if (!staged)
    assert.deepEqual(
      readdirSync(directory).sort(),
      producerAssets.concat("python-build.json").sort(),
      "Unexpected Python producer files",
    )
  for (const name of producerAssets) {
    if (name === archiveName) continue
    if (staged && name === "python.wasm") continue
    const bytes = readFileSync(resolve(directory, name))
    assert.equal(sha256(bytes), assets[name], name)
    if (name === "python.wasm") assert.equal(bytes.length, interpreterBytes, "interpreterBytes")
  }
  const archive = readFileSync(resolve(directory, archiveName))
  assert.equal(archive.length, archiveBytes, "archiveBytes")
  const digest = sha256(archive)
  assert.equal(digest, assets[archiveName], archiveName)
  const { descriptor } = decode(archive, inventory, digest)
  return { receipt, descriptor }
}
