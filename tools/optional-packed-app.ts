import assert from "node:assert/strict"
import { realpathSync } from "node:fs"
import { resolve } from "node:path"
import { createRuntime } from "@waffle-os/runtime"
import { PYTHON_ARGV0, PYTHON_PREPARED, pythonWasmUrl } from "@waffle-os/python"
import { PYTHON_STDLIB, pythonStdlibUrl, readPythonStdlib } from "@waffle-os/python/archive"
import { installGit } from "@waffle-os/git"
import { GIT_CLI_URL } from "@waffle-os/git/program"
import { qualifyPython } from "../packages/python/test/qualification.ts"

const expected = resolve(process.cwd(), "node_modules") + "/"
for (const name of [
  "@waffle-os/runtime",
  "@waffle-os/git",
  "@waffle-os/git/program",
  "@waffle-os/python",
  "@waffle-os/python/install",
  "@waffle-os/python/archive",
])
  assert.ok(realpathSync(new URL(import.meta.resolve(name))).startsWith(expected), name)
assert.ok(realpathSync(GIT_CLI_URL).startsWith(expected))
for (const asset of [pythonWasmUrl(), pythonStdlibUrl()])
  assert.ok(realpathSync(asset).startsWith(expected))
const runtime = createRuntime({ preparedReceipts: [PYTHON_PREPARED] })
try {
  const python = await qualifyPython(runtime, {
    workerUrl: new URL(import.meta.resolve("@waffle-os/runtime/workers/preview1")),
    wasmUrl: pythonWasmUrl(),
    archiveUrl: pythonStdlibUrl(),
  })
  const files = await readPythonStdlib()
  assert.equal(files.size, PYTHON_STDLIB.payloadFiles)
  const fs = runtime.filesystem
  for (const [path, bytes] of files) await fs.writeFile(`/${path}`, bytes)
  await fs.writeFile(PYTHON_ARGV0, await Bun.file(pythonWasmUrl()).bytes(), { mode: 0o755 })
  const script =
    "import os,sys; os.execv(sys.executable, [sys.executable, '-c', 'import json; print(json.dumps(42))'])"
  const child = await runtime.run(PYTHON_ARGV0, ["-c", script])
  assert.equal(child.exit?.code, 0, new TextDecoder().decode(child.stderr.bytes))
  assert.equal(new TextDecoder().decode(child.stdout.bytes), "42\n")
  const git = await installGit(runtime)
  try {
    await runtime.filesystem.mkdirp("/packed-git")
    let stdout = "",
      stderr = ""
    const status = await git.run({
      argv: ["init", "-b", "main"],
      cwd: "/packed-git",
      env: {},
      stdout: (bytes) => {
        stdout += new TextDecoder().decode(bytes)
      },
      stderr: (bytes) => {
        stderr += new TextDecoder().decode(bytes)
      },
    })
    assert.equal(status, 0, stderr)
    assert.equal(
      new TextDecoder().decode(await runtime.filesystem.readFile("/packed-git/.git/HEAD")),
      "ref: refs/heads/main\n",
    )
    console.log(
      JSON.stringify({
        packedPython: python,
        packedGit: { status, stdout, stderr, publicCliUrl: GIT_CLI_URL.href },
      }),
    )
  } finally {
    await git.dispose()
  }
} finally {
  await runtime.dispose()
}
assert.equal(runtime.disposed, true)
