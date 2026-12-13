import { writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { gunzipSync } from "node:zlib"
import { createDeterministicTarGz } from "../../../tools/tar-gz.ts"
import { pythonSource, sha256 } from "../scripts/python-source.ts"
import { archiveName, moduleName, pythonStartupRouteId, stdlibModule } from "../scripts/stdlib.ts"
import type { PythonStdlib } from "../src/stdlib-tar.ts"

const generated = "cross-build/wasm32-wasip1/build/lib.wasi-wasm32-3.15"
const standard = {
  "Lib/os.py": "# os\n",
  "Lib/empty.py": "",
  "cross-build/wasm32-wasip1/pybuilddir.txt": "build/lib.wasi-wasm32-3.15",
  [generated + "/_sysconfig_vars_test.json"]: "{}",
  [generated + "/_sysconfigdata_test.py"]: "build_time_vars = {}\n",
}

export function sampleArchive(extra: Record<string, string | Uint8Array> = {}, full = false) {
  const files = Object.entries({ ...standard, ...extra }).map(([path, body]) => ({
    path,
    bytes: Buffer.from(body),
    mode: 0o644,
  }))
  if (full) {
    for (let i = files.length; i < 2650; i++)
      files.push({ path: `Lib/test/${i}.py`, bytes: Buffer.alloc(0), mode: 0o644 })
  }
  const archive = createDeterministicTarGz(files)
  const descriptor: PythonStdlib = {
    cpython: pythonSource.revision,
    argv0: pythonSource.argv0,
    sha256: sha256(archive),
    compressedBytes: archive.length,
    tarBytes: gunzipSync(archive).length,
    payloadFiles: files.length,
    payloadBytes: files.reduce((sum, item) => sum + item.bytes.length, 0),
  }
  return { files, descriptor, archive }
}

export function producerFixture(
  root: string,
  input: Uint8Array,
  staged = false,
  extra: Record<string, string> = {},
) {
  const { descriptor, archive } = sampleArchive(extra, true)
  const assets = {
    "python.wasm": sha256(input),
    [archiveName]: descriptor.sha256,
    "python.NOTICES.txt": sha256("notice"),
    "python-licenses.json": sha256("{}"),
  }
  writeFileSync(resolve(root, archiveName), archive)
  writeFileSync(resolve(root, "python.NOTICES.txt"), "notice")
  writeFileSync(resolve(root, "python-licenses.json"), "{}")
  if (staged) writeFileSync(resolve(root, moduleName), stdlibModule(descriptor))
  else writeFileSync(resolve(root, "python.wasm"), input)
  return {
    cpython: pythonSource.revision,
    source: pythonSource,
    appliedPatches: [],
    startupRouteId: pythonStartupRouteId,
    profile: "shared",
    interpreterBytes: input.length,
    assets,
    archiveBytes: archive.length,
    tarBytes: descriptor.tarBytes,
    payloadFiles: descriptor.payloadFiles,
    payloadBytes: descriptor.payloadBytes,
  }
}
