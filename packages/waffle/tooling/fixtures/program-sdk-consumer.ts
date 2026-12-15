// Copied verbatim into the standalone install. Only public runtime entry points are available.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { brotliDecompressSync, gunzipSync } from "node:zlib"
import {
  createWafflifyPreparation,
  ForkProfileMode,
  programCOptimizationFlags,
  readWasiLibcPin,
  VerificationMode,
  wasiTarget,
  WASI_THREADS_TARGET,
  type WasiTarget,
  loadWafflifyPreparation,
  programBytesIdentity,
  PROGRAM_MAX_MEMORY_BYTES,
  runtimeBuildInputs,
  stageProgram,
  validatePreparedProgram,
  wasiBuildConfiguration,
  wasiCommandPath,
  wasiSysrootCommand,
} from "@waffle-os/runtime/tooling"

const engine = process.versions.bun ? "bun" : "node"
const root = resolve("node_modules/@waffle-os/runtime")
const bin = resolve("bin")
const cli = resolve(bin, "wafflify")
const optimizer = resolve(bin, "wasm-opt")
const work = resolve(engine)
mkdirSync(work)

function checkInstall() {
  const inputs = runtimeBuildInputs()
  assert.equal(inputs.root, root)
  assert.equal(inputs.transformer.commit, process.env.SDK_COMMIT)
  const manifest = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as {
    exports: Record<string, Record<string, string>>
    gitHead?: string
  }
  if (manifest.gitHead !== undefined) assert.equal(manifest.gitHead, inputs.transformer.commit)
  for (const [key, routes] of Object.entries(manifest.exports)) {
    const route = routes[engine]
    if (!route) continue
    const url = import.meta.resolve("@waffle-os/runtime" + key.slice(1))
    const path = realpathSync(fileURLToPath(url))
    assert.ok(path.startsWith(root + "/"), path)
    assert.equal(path, resolve(root, route))
  }
  assert.equal(realpathSync(wasiCommandPath()), resolve(root, "tooling/program/wasi-command.mjs"))
}

function nativeCompiler(path: string, pin: string | undefined) {
  return createWafflifyPreparation((bytes, profile) => {
    assert.ok(lstatSync(path).isFile())
    assert.equal(programBytesIdentity(readFileSync(path)).sha256, pin, "Wafflify pin mismatch")
    const input = resolve(work, "stripped.wasm")
    const output = resolve(work, "prepared.wasm")
    const receipt = resolve(work, "receipt.json")
    writeFileSync(input, bytes)
    execFileSync(path, [
      "process",
      input,
      "-o",
      output,
      "--json",
      "--receipt",
      receipt,
      "--profile",
      profile,
    ])
    return {
      wasm: new Uint8Array(readFileSync(output)),
      receipt: JSON.parse(readFileSync(receipt, "utf8")),
    }
  })
}

const threadedSource = `#include <pthread.h>
#include <unistd.h>
#include <sys/wait.h>
static void *run(void *arg) {
  pid_t pid = fork();
  if (!pid) _exit(0);
  if (pid < 0 || waitpid(pid, NULL, 0) != pid) return NULL;
  pthread_exit(arg);
}
int main(void) {
  pthread_t id;
  void *result = NULL;
  if (pthread_create(&id, NULL, run, &id)) return 1;
  return pthread_join(id, &result) || result != &id;
}
`

function compile(target: WasiTarget) {
  const recipe = { root: work, waffle: root, target }
  const archive = resolve(readWasiLibcPin(root).sysroots[target].asset)
  const [command, args] = wasiSysrootCommand(recipe)
  execFileSync(command, args, {
    stdio: "inherit",
    env: { ...process.env, WAFFLE_WASI_LIBC_ARCHIVE: archive },
  })
  const threaded = target === WASI_THREADS_TARGET
  const options = threaded ? { forkProfile: ForkProfileMode.Continuation } : {}
  const { linker, sysroot, cFlags, cLinkFlags } = wasiBuildConfiguration(recipe, options)
  const source = resolve(work, target + ".c")
  const wasm = resolve(work, target + ".wasm")
  const hello = '#include <stdio.h>\nint main(void) { puts("hello"); return 0; }\n'
  writeFileSync(source, threaded ? threadedSource : hello)
  execFileSync(
    linker,
    [`--target=${target}`, `--sysroot=${sysroot}`].concat(
      programCOptimizationFlags,
      cFlags,
      source,
      cLinkFlags,
      threaded ? ["-Wl,--import-memory,--shared-memory"] : [],
      `-Wl,--max-memory=${PROGRAM_MAX_MEMORY_BYTES}`,
      "-o",
      wasm,
    ),
  )
  return wasm
}

function checkStaged(source: string, base: string, threaded = false) {
  const output = resolve(work, base + ".wasm")
  const verification = threaded
    ? {
        target: WASI_THREADS_TARGET,
        profile: VerificationMode.Shared,
        forkProfile: ForkProfileMode.Continuation,
      }
    : {}
  stageProgram(source, output, verification, undefined, {
    optimizerExecutable: optimizer,
    emitSymbols: true,
    emitReferences: false,
    prepare: native,
  })
  const derivation = JSON.parse(readFileSync(resolve(work, base + "-program.json"), "utf8"))
  const bytes = readFileSync(output)
  const symbols = readFileSync(resolve(work, base + "-symbols.json"))
  const validate = (data: unknown, binary = bytes) =>
    validatePreparedProgram(data, binary, undefined, symbols)
  const { receipt } = validate(derivation)
  const replay = wasm.prepare(readFileSync(resolve(work, "stripped.wasm")))
  assert.equal(receipt.profile, threaded ? "supervised-thread" : "ordinary")
  if (threaded) assert.equal(receipt.fork, ForkProfileMode.Continuation)
  assert.deepEqual(receipt, replay.operation.receipt)
  assert.deepEqual(bytes, Buffer.from(replay.bytes))
  assert.deepEqual(gunzipSync(readFileSync(output + ".gz")), bytes)
  assert.deepEqual(brotliDecompressSync(readFileSync(output + ".br")), bytes)
  assert.ok(JSON.parse(symbols.toString()).names.includes("_start"))
  if (!threaded)
    assert.equal(
      execFileSync("node", [wasiCommandPath(), "--", output], { encoding: "utf8" }),
      "hello\n",
    )

  assert.throws(() => validate(derivation, bytes.subarray(1)), /Final program derivation identity/)
  assert.throws(
    () => validatePreparedProgram(derivation, bytes, undefined, symbols.subarray(1)),
    /Program symbols identity/,
  )
  const mixed = {
    ...derivation,
    transformer: { ...derivation.transformer, commit: "0".repeat(40) },
  }
  assert.throws(() => validate(mixed), /transformer commit differs/)
  derivation.operations.at(-1).receipt.output.sha256 = "0".repeat(64)
  assert.throws(() => validate(derivation), /Prepared receipt output differs/)
}

function checkRejections(input: Uint8Array) {
  assert.throws(
    () =>
      stageProgram(resolve("hello.wasm"), resolve(work, "wrong.wasm"), {}, undefined, {
        optimizerExecutable: cli,
      }),
    /Unpinned wasm-opt executable/,
  )
  assert.throws(() => nativeCompiler(cli, "0".repeat(64)).prepare(input), /Wafflify pin mismatch/)
  assert.throws(
    () => nativeCompiler(resolve(bin, "missing"), process.env.WAFFLIFY_SHA256).prepare(input),
    /ENOENT/,
  )
  const entry = fileURLToPath(import.meta.resolve("@waffle-os/runtime/tooling"))
  const source = resolve(dirname(entry), "program-optimize.ts")
  const saved = resolve(work, "held.ts")
  renameSync(source, saved)
  try {
    assert.throws(runtimeBuildInputs, /ENOENT/)
  } finally {
    renameSync(saved, source)
  }
}

checkInstall()
const native = nativeCompiler(cli, process.env.WAFFLIFY_SHA256)
const wasm = await loadWafflifyPreparation()
checkStaged(resolve("hello.wasm"), "command")
const shared = readFileSync("supervised.wasm")
const supervised = native.prepare(shared)
assert.equal(supervised.operation.receipt.profile, "supervised-thread")
assert.deepEqual(supervised, wasm.prepare(shared))
checkRejections(shared)
if (process.env.WASI_SDK_PATH) {
  checkStaged(compile(wasiTarget), "compiled")
  checkStaged(compile(WASI_THREADS_TARGET), "threaded", true)
}
console.log(`${engine} passed installed program SDK checks`)
