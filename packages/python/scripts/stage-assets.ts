import assert from "node:assert/strict"
import { sha256 } from "./python-source.ts"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { stagePythonArtifact } from "./build-python.ts"
import { assertPythonProducerReceipt } from "./stdlib.ts"

function acceptedReceipt(source: string, expectedSha256: string) {
  assert.match(expectedSha256, /^[a-f0-9]{64}$/, "Provide the accepted producer receipt SHA-256")
  const bytes = readFileSync(resolve(source, "python-build.json"))
  assert.equal(sha256(bytes), expectedSha256, "Producer receipt SHA-256")
  return bytes
}

export function verifyPythonReceipt(source: string, expectedSha256: string) {
  return assertPythonProducerReceipt(source, acceptedReceipt(source, expectedSha256)).receipt
}

/** Stage an externally accepted artifact; retain its original producer receipt verbatim. */
export function stagePythonAssets(source: string, output: string, receiptSha256: string) {
  assert.ok(!existsSync(output), `Asset output already exists: ${output}`)
  const original = acceptedReceipt(source, receiptSha256)
  const descriptor = stagePythonArtifact(source, output)
  assert.deepEqual(readFileSync(resolve(output, "python-build.json")), original)
  assert.deepEqual(readFileSync(resolve(source, "python-build.json")), original)
  return {
    files: descriptor.payloadFiles,
    bytes: descriptor.payloadBytes,
    output,
    producerReceiptSha256: receiptSha256,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [flag, receiptSha256, source, destination] = process.argv.slice(2)
  assert.ok(
    flag === "--receipt-sha256" && receiptSha256 && source,
    "Usage: node scripts/stage-assets.ts --receipt-sha256 HEX ACCEPTED_ARTIFACT [OUTPUT]",
  )
  const output = resolve(destination ?? resolve(import.meta.dirname, "../assets"))
  console.log(JSON.stringify(stagePythonAssets(resolve(source), output, receiptSha256)))
}
