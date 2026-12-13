import { producerFixture } from "../tests/stdlib-fixture.ts"
import { linkedImports } from "../../../tools/linked-imports.ts"
import {
  RUNTIME_PROC_SIGNATURES,
  RUNTIME_FS_SIGNATURES,
  RUNTIME_NET_SIGNATURES,
  WASI_PREVIEW1_SIGNATURES,
} from "../../waffle/core/preview1-abi.ts"
import { validateProgramDerivation } from "../../../tools/program-derivation.ts"
import {
  stagedProgramFiles,
  type WasiGuestVerification,
} from "../../../tools/program-build-tools.ts"
import {
  createReceiptedWasiRecipe,
  expectedSjljCompileFlags,
  expectedCLinkFlags,
} from "../../../tools/wasi-sjlj-flags-fixture.ts"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { dirname, resolve } from "node:path"
import test, { type TestContext } from "node:test"
import { brotliDecompressSync, gunzipSync } from "node:zlib"
import {
  commandHarness,
  compilePythonWasi,
  familyRecipe,
  familyTargetRoot,
  pythonAuditScript,
  pythonGuestVerification,
  pythonHostRunnerTemplate,
  pythonStagingOptions,
  pythonStartupRouteId,
  repositoryRoot,
  withPythonWorkspace,
  stagePythonArtifact,
  stagePythonPayload,
  validatePythonPayload,
} from "./build-python.ts"
import { pythonSource, regularFiles, sha256, verifyPythonSource } from "./python-source.ts"
import { auditWaffleSource } from "./waffle-source.ts"
import { cappedWasiFixture } from "./wasi-artifact-fixture.ts"
import { wafflifyPreparation } from "../../../tools/program-wafflify.ts"

function wasmInteger(value: number): number[] {
  const bytes: number[] = []
  do {
    const part = value & 127
    value >>>= 7
    bytes.push(part | (value ? 128 : 0))
  } while (value)
  return bytes
}

function wasmText(value: string): number[] {
  const encoded = Array.from(new TextEncoder().encode(value))
  return wasmInteger(encoded.length).concat(encoded)
}

function wasmSection(kind: number, body: readonly number[]): number[] {
  return [kind].concat(wasmInteger(body.length), body)
}

function wasmFunctionBody(instructions: readonly number[]): number[] {
  const body = [0].concat(instructions, [0x0b])
  return wasmInteger(body.length).concat(body)
}

function profileFixture(network = true): Buffer {
  const tables = new Map([
    ["runtime_proc", RUNTIME_PROC_SIGNATURES],
    ["runtime_fs", RUNTIME_FS_SIGNATURES],
    ["runtime_net", RUNTIME_NET_SIGNATURES],
    ["wasi_snapshot_preview1", WASI_PREVIEW1_SIGNATURES],
  ])
  const calls = linkedImports
    .get(pythonStartupRouteId + "/python")!
    .filter((name) => network || !name.startsWith("runtime_net."))
  const count = calls.length
  const types = wasmInteger(count + 1).concat([0x60, 0, 0])
  const imports = wasmInteger(count)
  for (const [index, call] of calls.entries()) {
    const [namespace, name] = call.split(".")
    const sig = tables.get(namespace!)?.get(name!)
    assert.ok(sig, call)
    types.push(0x60, sig.params.length, ...sig.params, sig.results.length, ...sig.results)
    imports.push(...wasmText(namespace!), ...wasmText(name!), 0, ...wasmInteger(index + 1))
  }
  const functions = [2, 0, 0]
  const memory = [1, 1, 1].concat(wasmInteger(4096))
  const exports = [2].concat(
    wasmText("_start"),
    [0],
    wasmInteger(count),
    wasmText("memory"),
    [2, 0],
  )
  const prestat = calls.indexOf("wasi_snapshot_preview1.fd_prestat_get")
  const fdstat = calls.indexOf("wasi_snapshot_preview1.fd_fdstat_get")
  const probe = (index: number) => [0x41, 3, 0x41, 0, 0x10].concat(wasmInteger(index), 0x1a)
  const code = [2].concat(
    wasmFunctionBody([0x10].concat(wasmInteger(count + 1))),
    wasmFunctionBody(probe(prestat).concat(probe(fdstat))),
  )
  const names = [4].concat(
    wasmInteger(fdstat),
    wasmText("__wasi_fd_fdstat_get"),
    wasmInteger(prestat),
    wasmText("__wasi_fd_prestat_get"),
    wasmInteger(count),
    wasmText("_start"),
    wasmInteger(count + 1),
    wasmText("__wasilibc_populate_preopens"),
  )
  return Buffer.from(
    [0, 97, 115, 109, 1, 0, 0, 0].concat(
      wasmSection(1, types),
      wasmSection(2, imports),
      wasmSection(3, functions),
      wasmSection(5, memory),
      wasmSection(7, exports),
      wasmSection(10, code),
      wasmSection(0, wasmText("name").concat(wasmSection(1, names))),
    ),
  )
}

function fixture(context: TestContext) {
  const parent = resolve(import.meta.dirname, "../.build")
  mkdirSync(parent, { recursive: true })
  const directory = mkdtempSync(resolve(parent, "python-build-test-"))
  context.after(() => rmSync(directory, { recursive: true, force: true }))
  const put = (name: string, bytes: string | Uint8Array) => {
    const path = resolve(directory, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, bytes)
  }
  put("initial-Lib/os.py", "# source os\n")
  put("initial-Lib/empty.py", "")
  put("initial-Lib/ensurepip/_bundled/example.whl", "unpruned wheel bytes")
  put("host/pybuilddir.txt", "build/lib.wasi-wasm32-3.15")
  put(
    "host/build/lib.wasi-wasm32-3.15/_sysconfigdata__wasi_wasm32.py",
    "build_time_vars = {'MACHDEP': 'wasi'}\n",
  )
  put("host/build/lib.wasi-wasm32-3.15/_sysconfig_vars__wasi_wasm32.json", '{"MACHDEP":"wasi"}')
  put("host/build/lib.wasi-wasm32-3.15/build-details.json", '{"source":"actual-generated-file"}')
  const output = resolve(directory, "artifact")
  mkdirSync(output)
  stagePythonPayload(resolve(directory, "initial-Lib"), resolve(directory, "host"), output)
  return { directory, output, put }
}

test("CPython uses the singular helper with explicit monorepo and family roots", () => {
  assert.equal(familyRecipe.root, repositoryRoot)
  assert.equal(familyRecipe.waffle, resolve(repositoryRoot, "packages/waffle"))
  assert.equal(familyTargetRoot, resolve(import.meta.dirname, "../.build/python"))
  const source = readFileSync(new URL("./build-python.ts", import.meta.url), "utf8")
  assert.match(source, /wasiSysrootCommand\(recipe\)/)
  assert.match(source, /wasiBuildConfiguration\(\{ \.\.\.recipe, env \}, pythonLinkOptions\)/)
  assert.match(source, /const pythonLinkOptions = \{ profile: true, sockets: true \} as const/)
  assert.match(source, /verifyLinkedInventoryArtifacts/)
  assert.doesNotMatch(source, /\.\/wasi-build\.ts|\.\/verify-wasi-guests\.ts/)
})

test("official build stages link shared waffle-process.o and waffle-sockets.o, use the Node WASI command runner, and cap memory", async (context) => {
  const wasiFixture = createReceiptedWasiRecipe({
    env: {
      PATH: "/tools",
      CFLAGS: "foreign flags",
      LDFLAGS: "foreign link flags",
    },
    extraLibraries: [
      "libwasi-emulated-signal.a",
      "libwasi-emulated-getpid.a",
      "libwasi-emulated-process-clocks.a",
    ],
  })
  context.after(wasiFixture.cleanup)
  const calls: Array<{
    command: string
    args: readonly string[]
    cwd: string | undefined
    env: NodeJS.ProcessEnv
  }> = []
  const verified: Array<{ path: string; options: WasiGuestVerification | undefined }> = []
  const inventoryChecks: Array<{
    artifacts: ReadonlyArray<{ readonly routeId: string; readonly wasmPath: string }>
    options: { readonly sdk?: string } | undefined
  }> = []
  const work = resolve(wasiFixture.root, "work")
  const result = await compilePythonWasi(work, {
    recipe: wasiFixture.recipe,
    prepare: async () => ({ source: "/src", initialLib: "/src/Lib" }),
    execute(command, args, options) {
      calls.push({ command, args, cwd: options.cwd, env: options.env })
    },
    verifier(path, options) {
      verified.push({ path, options })
    },
    verifyInventory(artifacts, options) {
      inventoryChecks.push({ artifacts, options })
    },
  })
  assert.equal(result.guest, "/src/cross-build/wasm32-wasip1/python.wasm")
  assert.equal(calls.length, 8)
  assert.equal(calls[0]?.command, "python3")
  assert.equal(calls[1]?.command, "flock")
  const steps = calls.slice(2)
  assert.deepEqual(
    steps.map((step) => step.args[3]),
    [
      "configure-build-python",
      "make-build-python",
      "pythoninfo-build",
      "configure-host",
      "make-host",
      "pythoninfo-host",
    ],
  )
  for (const step of steps) {
    assert.equal(step.command, "python3")
    assert.equal(step.cwd, "/src")
    assert.deepEqual(step.args.slice(0, 3), ["-X", "cpu_count=2", "Platforms/WASI"])
    const stageArgs = step.args.slice(3)
    assert.equal(step.env.WASI_SDK_PATH, wasiFixture.sdk)
    assert.equal(step.env.PATH, "/tools")
    assert.doesNotMatch(stageArgs.join(" "), /pthread|emscripten|import-memory|--wasi-sdk/)
    if (stageArgs[0] !== "configure-host") {
      assert.equal(step.env.CFLAGS, undefined)
      assert.equal(step.env.CPPFLAGS, undefined)
      assert.equal(step.env.LDFLAGS, undefined)
      continue
    }
    assert.deepEqual(stageArgs, [
      "configure-host",
      "--host-runner",
      pythonHostRunnerTemplate(),
      "--",
      "--config-cache",
      "--enable-ipv6",
    ])
    assert.ok(stageArgs[2]?.includes(commandHarness))
    const optimized = `--target=wasm32-wasip1 --sysroot=${wasiFixture.config.sysroot} -Oz -flto`
    assert.equal(step.env.CFLAGS, `${optimized} ${expectedSjljCompileFlags.join(" ")}`)
    assert.equal(
      step.env.CPPFLAGS,
      `--target=wasm32-wasip1 --sysroot=${wasiFixture.config.sysroot}`,
    )
    // LTO generates code at the final link, so the link carries the backend SjLj flags.
    assert.equal(
      step.env.LDFLAGS,
      `${optimized} -Wl,--max-memory=268435456 ${[wasiFixture.config.processObject, wasiFixture.config.socketsObject].concat(expectedCLinkFlags).join(" ")}`,
    )
  }
  assert.deepEqual(verified, [
    { path: result.guest, options: pythonGuestVerification(wasiFixture.sdk) },
  ])
  assert.deepEqual(pythonGuestVerification(wasiFixture.sdk).requiredImports, [
    "runtime_proc.process_id",
    "runtime_fs.cwd_route",
    "runtime_net.socket",
    "runtime_net.sendto",
  ])
  assert.deepEqual(inventoryChecks, [
    {
      artifacts: [{ routeId: pythonStartupRouteId, wasmPath: result.guest }],
      options: { sdk: wasiFixture.sdk },
    },
  ])
})

test("archive includes empty files and the original library, wheel, marker and generated tree", (context) => {
  const { directory, output } = fixture(context)
  const { files, descriptor } = validatePythonPayload(output)
  assert.equal(descriptor.payloadFiles, 7)
  assert.equal(files.get("Lib/empty.py")?.length, 0)
  for (const [path, bytes] of files) {
    const original = path
      .replace(/^Lib\//, "initial-Lib/")
      .replace(/^cross-build\/wasm32-wasip1\//, "host/")
    assert.equal(sha256(bytes), sha256(readFileSync(resolve(directory, original))))
  }
})

test("missing or redirected generated sysconfig files fail before an archive can be published", (context) => {
  const { directory, put } = fixture(context)
  put("host/pybuilddir.txt", "../../outside")
  assert.throws(
    () =>
      stagePythonPayload(
        resolve(directory, "initial-Lib"),
        resolve(directory, "host"),
        resolve(directory, "bad"),
      ),
    /pybuilddir/,
  )
  put("host/pybuilddir.txt", "build/lib.wasi-wasm32-3.15")
  rmSync(resolve(directory, "host/build/lib.wasi-wasm32-3.15/_sysconfig_vars__wasi_wasm32.json"))
  assert.throws(
    () =>
      stagePythonPayload(
        resolve(directory, "initial-Lib"),
        resolve(directory, "host"),
        resolve(directory, "missing"),
      ),
    /sysconfig JSON/,
  )
})

test("the producer refuses symbolic links in the initial library", (context) => {
  const { directory } = fixture(context)
  const lib = resolve(directory, "initial-Lib")
  symlinkSync(resolve(lib, "os.py"), resolve(lib, "linked.py"))
  assert.throws(
    () => stagePythonPayload(lib, resolve(directory, "host"), resolve(directory, "bad")),
    /Not a regular file/,
  )
})

function createDisassemblerStub(context: TestContext): string {
  const parent = resolve(import.meta.dirname, "../.build")
  mkdirSync(parent, { recursive: true })
  const sdk = mkdtempSync(resolve(parent, "python-build-sdk-"))
  context.after(() => rmSync(sdk, { recursive: true, force: true }))
  mkdirSync(resolve(sdk, "bin"), { recursive: true })
  const objdump = resolve(sdk, "bin/llvm-objdump")
  // The calls profileFixture's __wasilibc_populate_preopens body makes.
  writeFileSync(
    objdump,
    `#!/usr/bin/env node
const { readFileSync } = process.getBuiltinModule("node:fs");
const [flag, path] = process.argv.slice(2);
if (flag !== "--disassemble-symbols=__wasilibc_populate_preopens") process.exit(0);
const module = new WebAssembly.Module(readFileSync(path));
const imports = WebAssembly.Module.imports(module).filter((entry) => entry.kind === "function");
for (const name of ["fd_prestat_get", "fd_fdstat_get"]) {
  const index = imports.findIndex((entry) => entry.module === "wasi_snapshot_preview1" && entry.name === name);
  if (index >= 0) console.log(\`  call \${index}\`);
}
`,
  )
  chmodSync(objdump, 0o755)
  return sdk
}

function resolveTestSdk(context: TestContext): string {
  const current = process.env.WASI_SDK_PATH
  if (current && existsSync(resolve(current, "bin/llvm-objdump"))) return current
  return createDisassemblerStub(context)
}

test("a validated artifact stages without building and rejects legacy or altered interpreters", (context) => {
  const { directory, output, put } = fixture(context)
  const sdk = resolveTestSdk(context)
  const interpreter = profileFixture()
  const receipt = producerFixture(output, interpreter)
  const { assets } = receipt
  put("artifact/python-build.json", JSON.stringify(receipt))
  const staged = resolve(directory, "staged")
  stagePythonArtifact(output, staged, sdk)
  // The producer's files, what staging publishes for the interpreter, and the libc notices.
  const published = stagedProgramFiles("python", pythonStagingOptions)
  assert.deepEqual(
    regularFiles(staged),
    Array.from(
      new Set(
        regularFiles(output).concat(published, ["wasi-libc.NOTICES.txt", "python-stdlib.ts"]),
      ),
    ).sort(),
  )
  const finalBytes = readFileSync(resolve(staged, "python.wasm"))
  assert.ok(WebAssembly.validate(finalBytes))
  assert.ok(gunzipSync(readFileSync(resolve(staged, "python.wasm.gz"))).equals(finalBytes))
  assert.ok(
    brotliDecompressSync(readFileSync(resolve(staged, "python.wasm.br"))).equals(finalBytes),
  )
  assert.equal(
    WebAssembly.Module.customSections(new WebAssembly.Module(finalBytes), "name").length,
    0,
  )
  assert.deepEqual(readFileSync(resolve(output, "python.wasm")), interpreter)
  validateProgramDerivation(
    JSON.parse(readFileSync(resolve(staged, "python-program.json"), "utf8")),
    finalBytes,
    readFileSync(resolve(output, "python-build.json")),
    undefined,
    wafflifyPreparation,
  )
  for (const path of regularFiles(output).filter((name) => name !== "python.wasm"))
    assert.deepEqual(readFileSync(resolve(staged, path)), readFileSync(resolve(output, path)), path)
  // A producer from before the sockets link: same CPython and startup route, an authentic
  // receipt, but its interpreter still binds the libc socket stubs that return ENOSYS.
  const preNetwork = profileFixture(false)
  put("artifact/python.wasm", preNetwork)
  put(
    "artifact/python-build.json",
    JSON.stringify({
      ...receipt,
      interpreterBytes: preNetwork.length,
      assets: { ...assets, "python.wasm": sha256(preNetwork) },
    }),
  )
  assert.throws(
    () => stagePythonArtifact(output, resolve(directory, "pre-network"), sdk),
    /missing required import runtime_net\.socket/,
  )
  put("artifact/python.wasm", interpreter)
  put(
    "artifact/python-build.json",
    JSON.stringify({
      ...receipt,
      sourcePatch: { path: "patches/cpython-wasi-cwd.patch", sha256: "0".repeat(64) },
    }),
  )
  assert.throws(
    () => stagePythonArtifact(output, resolve(directory, "stale-startup"), sdk),
    /Legacy CPython PWD startup patch/,
  )
  put("artifact/python-build.json", JSON.stringify(producerFixture(output, cappedWasiFixture)))
  assert.throws(
    () => stagePythonArtifact(output, resolve(directory, "missing-shared-cwd"), sdk),
    /missing required import runtime_proc\.process_id/,
  )
  put("artifact/python.wasm", Uint8Array.from(interpreter).slice(0, -1))
  assert.throws(() => stagePythonArtifact(output, resolve(directory, "altered"), sdk))
})

test("source correspondence checks reject a changed pinned input", (context) => {
  const { directory, put } = fixture(context)
  put("source/Include/patchlevel.h", '#define PY_VERSION "3.15.2"\n')
  put("source/Platforms/WASI/config.toml", 'host-triple = "wasm32-wasip1"\n')
  put(
    "third-party/cpython/provenance.json",
    JSON.stringify({
      appliedPatches: [],
      sourceCorrespondence: {
        "Platforms/WASI/config.toml": sha256('host-triple = "wasm32-wasip1"\n'),
      },
    }),
  )
  verifyPythonSource(directory, resolve(directory, "source"))
  put("source/Platforms/WASI/config.toml", "changed upstream source")
  assert.throws(
    () => verifyPythonSource(directory, resolve(directory, "source")),
    /Platforms\/WASI\/config.toml/,
  )
})

test("owned compiler scratch is removed after failure while caller data survives", async (context) => {
  const { directory, put } = fixture(context)
  put("scratch/caller.txt", "preserve")
  let created = ""
  await assert.rejects(
    withPythonWorkspace(resolve(directory, "scratch"), async (work) => {
      created = work
      writeFileSync(resolve(work, "compiler-output"), "disposable")
      throw new Error("build failure")
    }),
    /build failure/,
  )
  assert.equal(readFileSync(resolve(directory, "scratch/caller.txt"), "utf8"), "preserve")
  assert.throws(() => readFileSync(resolve(created, "compiler-output")), /ENOENT/)
})

test("generated Python audit imports resolve in Node from the package directory", (context) => {
  const { directory, put } = fixture(context)
  put(
    "audit-api.mjs",
    "export class Wasi {}\nexport function allocateSharedControl() {}\nexport function installLibcProfile() {}\nexport class SharedFilesystem {}\nexport class VfsRuntimeClient {}\n",
  )
  const script = pythonAuditScript(
    {
      api: resolve(directory, "audit-api.mjs"),
      filesystemWorker: resolve(directory, "audit-fs-worker.mjs"),
    },
    auditWaffleSource(repositoryRoot),
  )
  const body = script.indexOf("const output=")
  assert.ok(body > 0)
  execFileSync("node", ["--input-type=module", "-e", script.slice(0, body)], {
    cwd: resolve(repositoryRoot, "packages/python"),
    stdio: "pipe",
  })
})
