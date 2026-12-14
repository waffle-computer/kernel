import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { test } from "node:test"
import { PYTHON_STDLIB, pythonStdlibUrl, readPythonStdlib } from "@waffle-os/python/archive"

const archive = await readFile(pythonStdlibUrl())

test("the public reader verifies the default asset before returning relative file names", async (context) => {
  context.mock.method(globalThis, "fetch", async (url: URL) => {
    assert.equal(url.href, pythonStdlibUrl().href)
    return new Response(archive)
  })
  const files = await readPythonStdlib()
  assert.ok(Object.isFrozen(PYTHON_STDLIB))
  assert.equal(files.size, PYTHON_STDLIB.payloadFiles)
  let total = 0
  for (const [path, bytes] of files) {
    assert.ok(!path.startsWith("/"))
    total += bytes.byteLength
  }
  assert.equal(total, PYTHON_STDLIB.payloadBytes)
  assert.ok(files.has("Lib/json/__init__.py"))
  assert.ok(files.has("cross-build/wasm32-wasip1/pybuilddir.txt"))
})

test("byte overrides retain the package length and digest pins", async () => {
  await assert.rejects(readPythonStdlib({ archive: archive.subarray(1) }), /byte count mismatch/)
  const corrupted = new Uint8Array(archive)
  corrupted.fill(0, 0, 1)
  await assert.rejects(readPythonStdlib({ archive: corrupted }), /SHA-256 mismatch/)
  const files = await readPythonStdlib({ archive })
  assert.equal(files.size, PYTHON_STDLIB.payloadFiles)
})

test("abort before fetch or during a blocked read leaves no pending body", async (context) => {
  const controller = new AbortController()
  const entered = Promise.withResolvers<void>()
  const reason = new Error("inventory cancelled")
  let cancelled: unknown
  const body = new ReadableStream(
    {
      pull() {
        entered.resolve()
      },
      cancel(error) {
        cancelled = error
      },
    },
    { highWaterMark: 0 },
  )
  const fetch = context.mock.method(globalThis, "fetch", async () => new Response(body))
  await assert.rejects(readPythonStdlib({ signal: AbortSignal.abort(reason) }), reason)
  assert.equal(fetch.mock.callCount(), 0)
  const reading = readPythonStdlib({ signal: controller.signal })
  await entered.promise
  controller.abort(reason)
  await assert.rejects(reading, reason)
  assert.equal(cancelled, reason)
})
