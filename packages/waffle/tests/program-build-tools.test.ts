import { expectTypeOf, test } from "bun:test"
import type { PreparedReceipt } from "#prepared-receipt"
import type { PreparedReceipt as PublicReceipt } from "@waffle-os/runtime/programs"
import type { WafflifyProcessOperation } from "../../../tools/program-preparation.ts"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import wabt from "wabt"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { createDeterministicTarGz } from "../../../tools/tar-gz.ts"
import { hasSysrootOutputs, wasiSysrootOutputs } from "../../../tools/wasi-libc-install.ts"
import {
  packageProgramTools,
  programToolSources,
  waylandSdkSources,
} from "../tooling/program-tools-package"
import { CHILD_LIMIT_MS, testCap } from "./subprocess-caps.ts"

const packageRoot = resolve(import.meta.dir, "..")
const repository = resolve(packageRoot, "../..")

test("repository tools, packaged tools and public companions share the same receipt type", () => {
  expectTypeOf<WafflifyProcessOperation["receipt"]>().toEqualTypeOf<PreparedReceipt>()
  expectTypeOf<PreparedReceipt>().toEqualTypeOf<PublicReceipt>()
})

const consumer = `
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  wasiTarget, wasiBuildConfiguration, wasiSysrootCommand,
  wasiCargoEnvironment, wasiBuildEnvironment, verifyWasiGuest, functionNames,
  type WasiBuildRecipe, type WasiGuestVerification, loadWafflifyPreparation, validateProgramDerivation,
  type ProgramPreparation, type WafflifyProcessOperation,
  createWafflifyPreparation, validatePreparedProgram, runtimeBuildInputs, guestImportSignature,
  stagedProgramFiles, wasiCommandPath, transformationProvenance, programBytesIdentity,
  programReleaseEnvironment, programCOptimizationFlags, programOptimizerPath, programOptimizer,
  programOptimizationEnvironment, programOptimizationFlags, programOptimizationPolicy,
  parseWasiLibcPin, parseWasiTarget, findWasiSdk, resolveWasiSdk,
  createDeterministicTarGz, readDeterministicTarGz, readDeterministicTarGzEntries,
  readUpstreamTarGzFile, assertInternalRelativeSymlink, type TarEntry, type ParsedTarArchive,
  releaseDownload, type ReleaseDownloadOptions,
  admittedMaximumPages, PROGRAM_MAX_MEMORY_BYTES, SHARED_MEMORY_MAX_PAGES, THREAD_DEFAULT_MEMORY_PAGES,
} from "@waffle-os/runtime/tooling";
const entry = import.meta.resolve("@waffle-os/runtime/tooling");
assert.ok(entry.endsWith(process.env.EXPECTED_ENTRY_SUFFIX ?? "missing"), entry);
const declaredPages: number = SHARED_MEMORY_MAX_PAGES + 1;
const usualPages = PROGRAM_MAX_MEMORY_BYTES / 65_536;
assert.equal(admittedMaximumPages(1, THREAD_DEFAULT_MEMORY_PAGES), THREAD_DEFAULT_MEMORY_PAGES);
assert.equal(admittedMaximumPages(1, declaredPages), usualPages);
assert.equal(admittedMaximumPages(usualPages + 1, declaredPages), SHARED_MEMORY_MAX_PAGES);
assert.equal(admittedMaximumPages(declaredPages, declaredPages), undefined);
const inputs = runtimeBuildInputs();
assert.equal(inputs.root, resolve("node_modules/@waffle-os/runtime"));
const manifestPath = resolve(inputs.root, "package.json");
const manifestBytes = readFileSync(manifestPath);
const manifest = JSON.parse(manifestBytes.toString());
assert.equal(inputs.version, manifest.version);
assert.equal(inputs.waffleHostInterface, manifest.waffleHostInterface);
assert.deepEqual(inputs.transformer, transformationProvenance());
try {
  for (const waffleHostInterface of [0, 1.5, "1", Number.MAX_SAFE_INTEGER + 1]) {
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, waffleHostInterface }));
    assert.throws(runtimeBuildInputs, /positive safe integer/);
  }
} finally { writeFileSync(manifestPath, manifestBytes); }
const clock = guestImportSignature("wasi_snapshot_preview1", "clock_time_get");
assert.ok(clock);
clock.params.length = clock.results.length = 0;
assert.deepEqual(guestImportSignature("wasi_snapshot_preview1", "clock_time_get"),
  { params: [127, 126, 127], results: [127] });
assert.deepEqual(guestImportSignature("runtime_proc", "getpid"), { params: [], results: [127] });
assert.ok(guestImportSignature("runtime_net", "socket"));
assert.ok(guestImportSignature("runtime_fs", "getcwd"));
assert.equal(guestImportSignature("runtime_proc", "unknown"), undefined);
assert.equal(guestImportSignature("unknown", "getpid"), undefined);
const runner = wasiCommandPath();
assert.equal(runner, resolve(inputs.root, "tooling/program/wasi-command.mjs"));
assert.doesNotMatch(readFileSync(runner, "utf8"), /registerHooks|runtime-source/);
execFileSync("node", [runner, "--clock-realtime-ns", "42", "--require-clock-read", "--", "clock.wasm"]);
const root = resolve("fixture-" + process.env.RUNTIME);
const waffle = resolve(root, "selected-waffle");
const sdk = resolve(root, "sdk");
mkdirSync(resolve(waffle, "scripts"), { recursive: true });
mkdirSync(resolve(sdk, "bin"), { recursive: true });
writeFileSync(resolve(sdk, "bin/clang"), "#!/bin/sh\\nexit 1\\n", { mode: 0o755 });
writeFileSync(resolve(sdk, "VERSION"), "35.0+m\\nwasi-libc: 1b72a152edb3\\nllvm: 5b10d2d74929\\n");
const pinJson = readFileSync(resolve("node_modules/@waffle-os/runtime/scripts/wasi-libc.json"), "utf8");
writeFileSync(resolve(waffle, "scripts/wasi-libc.json"), pinJson);
const outputs = ${JSON.stringify(wasiSysrootOutputs())};
const builderLines = ['set -eu', '[ "$1" = --target ] && [ "$2" = wasm32-wasip1 ] && shift 2'].concat(
  outputs.map((rel) => 'mkdir -p "$(dirname "$1/' + rel + '")" && printf ' + (rel.endsWith('/libc.a') ? 'fixture' : 'ok') + ' > "$1/' + rel + '"'),
  ['mkdir -p "$1/share/wasm32-wasip1" && printf ' + JSON.stringify(outputs.join("\\n") + "\\n") + ' > "$1/share/wasm32-wasip1/sysroot-outputs.txt"'],
);
writeFileSync(resolve(waffle, "scripts/build-wasi-libc.sh"), builderLines.join("\\n") + "\\n");
const recipe: WasiBuildRecipe = {
  root, waffle, env: { ...process.env, WAFFLE_DEV_SYSROOT: undefined, WASI_SDK_PATH: sdk, RUSTFLAGS: "discard" },
};
const pin = parseWasiLibcPin(pinJson);
assert.equal(parseWasiTarget("wasm32-wasip1"), wasiTarget);
assert.equal(findWasiSdk(pin, recipe.env)?.sdk, sdk);
assert.equal(resolveWasiSdk(pin, recipe.env).sdk, sdk);
assert.equal(programReleaseEnvironment.CARGO_PROFILE_RELEASE_OPT_LEVEL, "z");
assert.ok(programCOptimizationFlags.includes("-Oz"));
assert.equal(programOptimizerPath(root, { WASM_OPT: process.execPath }), process.execPath);
assert.equal(wasiTarget, "wasm32-wasip1");
const config = wasiBuildConfiguration(recipe);
assert.equal(config.builder, resolve(waffle, "scripts/build-wasi-libc.sh"));
assert.equal(config.identity, createHash("sha256").update(sdk)
  .update(readFileSync(resolve(sdk, "VERSION")))
  .update(readFileSync(config.builder))
  .update(readFileSync(resolve(waffle, "scripts/wasi-libc.json")))
  .update(wasiTarget)
  .digest("hex"));
assert.equal(existsSync(config.sysroot), false);
assert.equal(wasiCargoEnvironment(recipe, "target").RUSTFLAGS, undefined);
const [command, args] = wasiSysrootCommand(recipe);
assert.equal(command, "flock");
assert.equal(args.at(-1), waffle);
assert.equal(args.at(-2), root);
const env = wasiBuildEnvironment(recipe, "target");
assert.equal(env.CARGO_TARGET_DIR, resolve(root, "target"));
assert.ok(env.CARGO_ENCODED_RUSTFLAGS?.includes("--max-memory=268435456"));
assert.equal(readFileSync(resolve(config.sysroot, "lib/wasm32-wasip1/libc.a"), "utf8"), "fixture");
const updatedPin = { ...JSON.parse(pinJson), tag: "waffle-v0.1.99" };
writeFileSync(resolve(waffle, "scripts/wasi-libc.json"), JSON.stringify(updatedPin, null, 2) + "\\n");
assert.notEqual(wasiBuildConfiguration(recipe).identity, config.identity);
const header = [0, 97, 115, 109, 1, 0, 0, 0];
const custom = (payload: number[]) => [0, payload.length + 5, 4, 110, 97, 109, 101].concat(payload);
const module = (sections: number[]) => new WebAssembly.Module(Uint8Array.from(header.concat(sections)));
const names: Map<string, number> = functionNames(module(custom([1, 7, 2, 0, 1, 97, 7, 1, 98])
  .concat(custom([0, 2, 1, 120]), custom([1, 4, 1, 9, 1, 97]))));
assert.deepEqual(Array.from(names), [["a", 9], ["b", 7]]);
assert.equal(functionNames(module([])).size, 0);
assert.throws(() => functionNames(module(custom([1, 4, 1, 0, 2, 97]))), /truncated/);
const guest = resolve(root, "capped.wasm");
const bytes = Uint8Array.from(header.concat([5, 5, 1, 1, 1, 128, 32]));
writeFileSync(guest, bytes);
const verification: WasiGuestVerification = { sdk, filesystemAdapter: "fixture::wasi" };
verifyWasiGuest(guest, verification);
writeFileSync(guest, Uint8Array.from(header.concat([5, 3, 1, 0, 1])));
assert.throws(() => verifyWasiGuest(guest, verification), /unshared maximum/);
const directory = resolve("node_modules/@waffle-os/runtime", process.env.RUNTIME === "node" ? "dist/tooling/program" : "tooling/program");
const extension = process.env.RUNTIME === "node" ? ".js" : ".ts";
const derivation = await import(pathToFileURL(resolve(directory, "program-derivation" + extension)).href);
const optimizer = await import(pathToFileURL(resolve(directory, "program-optimize" + extension)).href);
const sources = derivation.transformationSourceIdentity();
const provenance = transformationProvenance();
assert.equal(provenance.commit, process.env.TRANSFORMER_COMMIT);
assert.deepEqual(sources, {
  buildToolsSha256: createHash("sha256").update(readFileSync(resolve(directory, "program-build-tools.ts"))).digest("hex"),
  optimizerSourceSha256: createHash("sha256").update(readFileSync(resolve(directory, "program-optimize.ts"))).digest("hex"),
});
const metadata = resolve(directory, "program-transformer.json");
renameSync(metadata, metadata + ".held");
try { assert.throws(() => derivation.transformationProvenance(), /ENOENT/); }
finally { renameSync(metadata + ".held", metadata); }
const identity = programBytesIdentity(bytes);
const tarEntry: TarEntry = { path: "fixture/guest", bytes, mode: 0o644 };
const archive = createDeterministicTarGz([tarEntry]);
const parsed: ParsedTarArchive = readDeterministicTarGzEntries(archive);
assert.deepEqual(parsed.files, readDeterministicTarGz(archive));
assert.deepEqual(readUpstreamTarGzFile(archive, "guest", "fixture"), Buffer.from(bytes));
assertInternalRelativeSymlink("fixture/alias", "guest", "fixture");
const download: ReleaseDownloadOptions = {
  expectedSha256: identity.sha256,
  fetch: async () => new Response(bytes),
};
const response: Response = await releaseDownload("https://example.invalid/guest", download);
assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
const policy = {
  policy: programOptimizationPolicy, version: programOptimizer.version,
  sha256: programOptimizer.linuxX64Sha256,
  flags: Array.from(programOptimizationFlags), environment: programOptimizationEnvironment,
};
const receipt = {
  operation: "optimize-and-strip-program", input: identity, output: identity, transformer: provenance,
  operations: [{ format: 1, stage: "wasm-opt-before-name-strip", input: identity, output: identity,
    optimizer: policy, producerReceipt: null },
    { operation: "strip-wasm-name-sections", input: identity, output: identity }],
};
derivation.validateProgramDerivation(receipt, bytes);
const prepare: ProgramPreparation<WafflifyProcessOperation> = await loadWafflifyPreparation();
const product = prepare.prepare(bytes);
const result = product.operation;
assert.deepEqual(result.receipt.source, identity);
assert.equal(result.receipt.profile, "ordinary");
assert.equal(result.receipt.output.sha256, createHash("sha256").update(product.bytes).digest("hex"));
const operations: unknown[] = receipt.operations;
const prepared = { ...receipt, output: result.output, operations: operations.concat(result) };
assert.equal(inputs.revision, result.revision);
assert.equal(inputs.interruptRevision, result.interruptRevision);
const external: ProgramPreparation<WafflifyProcessOperation> = createWafflifyPreparation((input, profile) => {
  assert.deepEqual(input, bytes);
  assert.equal(profile, "ordinary");
  return { wasm: product.bytes, receipt: JSON.parse(JSON.stringify(result.receipt)) };
});
assert.deepEqual(external.prepare(bytes), product);
assert.throws(() => createWafflifyPreparation(() => ({ wasm: product.bytes, receipt: {} })).prepare(bytes),
  /Invalid prepared program receipt/);
assert.deepEqual(stagedProgramFiles("guest", { prepare: external, emitSymbols: true, emitReferences: false }, 0),
  ["guest.wasm", "guest.wasm.gz", "guest.wasm.br", "guest-program.json", "guest-symbols.json"]);
const checked = validatePreparedProgram(prepared, product.bytes);
assert.deepEqual(checked.receipt, result.receipt);
assert.deepEqual(checked.imports, ["__waffle_fatal"]);
const otherCommit = "0".repeat(40);
const mixed = { ...prepared, transformer: { ...provenance, commit: otherCommit } };
assert.throws(() => validatePreparedProgram(mixed, product.bytes), /transformer commit differs/);
assert.deepEqual(validatePreparedProgram(mixed, product.bytes, undefined, undefined, otherCommit), checked);
assert.throws(() => validatePreparedProgram(prepared, bytes), /Final program derivation identity/);
validateProgramDerivation(prepared, product.bytes, undefined, undefined, prepare);
const reference = prepare.companion!.render("guest", result);
assert.ok(reference.includes(result.output.sha256));
assert.equal(prepare.companion!.suffix, "-prepared.ts");
assert.throws(() => validateProgramDerivation(prepared, product.bytes));
assert.throws(() => prepare.validate({ ...result, revision: result.revision + 1 }, product.bytes), /Rebuild/);
assert.throws(() => prepare.prepare(product.bytes), /__waffle_fatal/);
assert.throws(() => derivation.validateProgramDerivation({ ...receipt,
  transformer: { ...provenance, optimizerSourceSha256: "0".repeat(64) } }, bytes), /Optimizer source changed/);
assert.throws(() => derivation.validateProgramDerivation({ ...receipt,
  output: { ...identity, sha256: "0".repeat(64) } }, bytes), /Final program derivation identity/);
const source = resolve(directory, "program-optimize.ts");
const original = readFileSync(source);
try {
  writeFileSync(source, Buffer.concat([original, Buffer.from("\\n// changed source\\n")]));
  assert.throws(() => derivation.transformationProvenance());
} finally { writeFileSync(source, original); }
const features = Array.from(new TextEncoder().encode("not-supported"));
const featurePayload = [15].concat(Array.from(new TextEncoder().encode("target_features")), [1, 43, features.length], features);
writeFileSync(guest, Uint8Array.from(header.concat([0, featurePayload.length], featurePayload)));
assert.throws(() => optimizer.optimizeProgram({ source: guest, destination: resolve(root, "out.wasm"), verify() {} }), /Unsupported program target feature/);
`

const prepareRemedy = "run `bun run prepare:package` after the final commit"

/** The pack copies the gitignored tools `prepare` staged; fail with the remedy when they are stale. */
function assertPreparedForHead(): string {
  const staged = join(packageRoot, "tooling/program")
  const receiptPath = join(staged, "program-transformer.json")
  assert.ok(existsSync(receiptPath), `Missing ${receiptPath}; ${prepareRemedy}.`)
  const head = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repository,
    encoding: "utf8",
  }).trim()
  const { commit } = JSON.parse(readFileSync(receiptPath, "utf8")) as { commit: string }
  assert.equal(
    commit,
    head,
    `Packaged program tools were prepared from ${commit}, but HEAD is ${head}; ${prepareRemedy}.`,
  )
  for (const file of programToolSources)
    assert.deepEqual(
      readFileSync(join(staged, file)),
      readFileSync(join(repository, "tools", file)),
      `Packaged tooling/program/${file} differs from tools/${file}; ${prepareRemedy}.`,
    )
  return head
}

/** Fills `directory` with a stand-in for every tool source, some of which are in folders. */
function writeToolSources(directory: string, text: (file: string) => string): void {
  for (const file of programToolSources) {
    mkdirSync(dirname(join(directory, file)), { recursive: true })
    writeFileSync(join(directory, file), text(file))
  }
}

function checkWorkspacePrepare(scratch: string, installed: string): void {
  const workspace = join(scratch, "packages/waffle")
  cpSync(installed, workspace, { recursive: true })
  writeToolSources(join(scratch, "tools"), () => "// foreign consumer helper\n")
  const receipt = readFileSync(join(installed, "tooling/program/program-transformer.json"))
  const prepare = () =>
    execFileSync(process.execPath, [join(workspace, "prepare.ts")], {
      cwd: workspace,
      env: { ...process.env, CARGO: "/bin/false" },
      stdio: "pipe",
    })
  prepare()
  const runner = "tooling/program/wasi-command.mjs"
  assert.deepEqual(readFileSync(join(workspace, runner)), readFileSync(join(installed, runner)))
  rmSync(join(workspace, runner))
  assert.throws(prepare, /Missing packaged WASI command/)
  for (const directory of ["tooling/program", "dist/tooling/program"]) {
    assert.deepEqual(readFileSync(join(workspace, directory, "program-transformer.json")), receipt)
    for (const file of programToolSources)
      assert.deepEqual(
        readFileSync(join(workspace, directory, file)),
        readFileSync(join(installed, "tooling/program", file)),
      )
  }
}

function checkConsumerTypes(scratch: string) {
  // Node's declarations omit WebAssembly. Check the packed downloader alone with only Node
  // globals, in addition to the full public entry with Bun's Wasm globals.
  writeFileSync(
    join(scratch, "download.ts"),
    `
    import { releaseDownload, type ReleaseDownloadOptions } from "./node_modules/@waffle-os/runtime/tooling/program/ci-release-download.ts"
    const options: ReleaseDownloadOptions = { fetch, signal: AbortSignal.timeout(1000) }
    const response: Response = await releaseDownload("https://example.invalid/asset", options)
    await response.arrayBuffer()
  `,
  )
  const typeRoots = [
    join(packageRoot, "node_modules/@types"),
    join(repository, "node_modules/@types"),
  ]
  for (const [types, file] of [
    ["bun", "consumer.ts"],
    ["node", "download.ts"],
  ] as const) {
    writeFileSync(
      join(scratch, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ESNext",
          lib: ["ESNext"],
          module: "NodeNext",
          moduleResolution: "NodeNext",
          noEmit: true,
          strict: true,
          skipLibCheck: true,
          allowImportingTsExtensions: true,
          types: [types],
          typeRoots,
        },
        files: [file],
      }),
    )
    execFileSync(join(packageRoot, "node_modules/.bin/tsc"), ["-p", scratch], { stdio: "inherit" })
  }
}

function checkLazyCompiler(scratch: string, installed: string, runtime: string) {
  const compiler = join(
    installed,
    runtime === "node" ? "dist/interrupt/wafflify-prepare.js" : "interrupt/wafflify-prepare.ts",
  )
  const held = compiler + ".held"
  renameSync(compiler, held)
  try {
    const probe = `
      const tools = await import("@waffle-os/runtime/tooling")
      tools.runtimeBuildInputs()
      tools.guestImportSignature("runtime_proc", "getpid")
      tools.createWafflifyPreparation(() => { throw Error("unexpected preparation") })
    `
    execFileSync(runtime, ["--eval", probe], { cwd: scratch, stdio: "pipe" })
  } finally {
    renameSync(held, compiler)
  }
}

/** A shared-memory program runs through the installed package's own kernel. */
function checkKernelRunner(
  compiler: Awaited<ReturnType<typeof wabt>>,
  scratch: string,
  runner: string,
) {
  const directory = join(scratch, "kernel")
  mkdirSync(directory)
  const module = compiler.parseWat(
    "shared.wat",
    `(module
    (import "env" "memory" (memory 1 1 shared))
    (import "wasi" "thread-spawn" (func (param i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (export "memory" (memory 0))
    (func (export "wasi_thread_start") (param i32 i32))
    (func (export "_start") (call $exit (i32.const 7))))`,
    { threads: true },
  )
  try {
    writeFileSync(join(directory, "shared.wasm"), module.toBinary({}).buffer, { mode: 0o755 })
  } finally {
    module.destroy()
  }
  const run = () =>
    spawnSync(
      "node",
      [runner, "--dir", `${directory}=${directory}`, "--", join(directory, "shared.wasm")],
      { cwd: scratch, encoding: "utf8", input: "", timeout: CHILD_LIMIT_MS },
    )
  const result = run()
  assert.equal(result.status, 7, result.stderr)
  assert.equal(result.stdout, "")
  return run
}

async function checkRunner(scratch: string, installed: string) {
  const runner = join(installed, "tooling/program/wasi-command.mjs")
  const imported = spawnSync(
    "node",
    [
      "--input-type=module",
      "--eval",
      `await import(${JSON.stringify(runner)}); console.log("imported")`,
    ],
    { cwd: scratch, encoding: "utf8" },
  )
  assert.equal(imported.status, 0, imported.stderr)
  assert.equal(imported.stdout, "imported\n")
  const compiler = await wabt()
  const runThreaded = checkKernelRunner(compiler, scratch, runner)
  const module = compiler.parseWat(
    "clock.wat",
    `(module
    (import "wasi_snapshot_preview1" "clock_time_get" (func $clock (param i32 i64 i32) (result i32)))
    (memory (export "memory") 1)
    (func (export "_start")
      (if (call $clock (i32.const 0) (i64.const 1) (i32.const 0)) (then unreachable))
      (if (i64.ne (i64.load (i32.const 0)) (i64.const 42)) (then unreachable))))`,
  )
  try {
    writeFileSync(join(scratch, "clock.wasm"), module.toBinary({}).buffer)
  } finally {
    module.destroy()
  }

  // A private command must run even when the package's kernel entry cannot be loaded.
  const entry = join(installed, "dist/index.js")
  const held = entry + ".held"
  renameSync(entry, held)
  try {
    const failed = runThreaded()
    assert.equal(failed.status, 126, failed.stderr)
    assert.match(failed.stderr, /shared.wasm: cannot start:/)
    execFileSync(
      "node",
      [runner, "--clock-realtime-ns", "42", "--require-clock-read", "--", "clock.wasm"],
      { cwd: scratch, timeout: CHILD_LIMIT_MS },
    )
  } finally {
    renameSync(held, entry)
  }
}

// It prepares a C library, which needs Linux.
test.skipIf(process.platform !== "linux")(
  "packed build tools work without the repository in Node, Bun and a typed consumer",
  async () => {
    const head = assertPreparedForHead()
    const scratch = mkdtempSync(join(tmpdir(), "waffle-build-tools-"))
    try {
      const installed = join(scratch, "node_modules/@waffle-os/runtime")
      mkdirSync(installed, { recursive: true })
      const archive = join(scratch, "waffle.tgz")
      execFileSync("bun", ["pm", "pack", "--ignore-scripts", "--filename", archive], {
        cwd: packageRoot,
        stdio: "pipe",
      })
      execFileSync("tar", ["-xzf", archive, "--strip-components=1", "-C", installed])
      for (const file of programToolSources) {
        const original = readFileSync(join(repository, "tools", file))
        assert.deepEqual(readFileSync(join(installed, "tooling/program", file)), original)
        assert.deepEqual(readFileSync(join(installed, "dist/tooling/program", file)), original)
      }
      for (const file of ["scripts/build-wasi-libc.sh", "scripts/wasi-libc.json"])
        assert.deepEqual(readFileSync(join(installed, file)), readFileSync(join(packageRoot, file)))
      execFileSync(process.execPath, [join(installed, "prepare.ts")], {
        cwd: installed,
        env: { ...process.env, CARGO: "/bin/false" },
        stdio: "pipe",
      })
      writeFileSync(join(scratch, "package.json"), '{"type":"module","private":true}\n')
      writeFileSync(join(scratch, "consumer.ts"), consumer)
      const provenance = JSON.parse(
        readFileSync(join(installed, "tooling/program/program-transformer.json"), "utf8"),
      )
      assert.equal(provenance.commit, head)
      // A consumer repository must not become the transformer's provenance.
      execFileSync("git", ["init", "--quiet"], { cwd: scratch })
      execFileSync(
        "git",
        [
          "-c",
          "user.name=fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "--allow-empty",
          "--quiet",
          "-m",
          "consumer",
        ],
        { cwd: scratch },
      )
      checkWorkspacePrepare(scratch, installed)
      await checkRunner(scratch, installed)
      for (const runtime of ["node", "bun"]) {
        checkLazyCompiler(scratch, installed, runtime)
        execFileSync(runtime, ["consumer.ts"], {
          cwd: scratch,
          env: {
            ...process.env,
            RUNTIME: runtime,
            TRANSFORMER_COMMIT: provenance.commit,
            EXPECTED_ENTRY_SUFFIX:
              runtime === "node"
                ? "/dist/tooling/program/program-build-tools.js"
                : "/tooling/program/program-build-tools.ts",
          },
          stdio: "pipe",
        })
      }
      checkConsumerTypes(scratch)

      // Standalone npm consumer (no Waffle checkout) runs packaged build-wasi-libc.sh with
      // GITHUB_ACTIONS=true, GITHUB_TOKEN, and cold CI_RELEASE_CACHE over GitHub-shaped fetch.
      const standalone = mkdtempSync(join(tmpdir(), "waffle-standalone-libc-"))
      try {
        const standalonePkg = join(standalone, "pkg")
        const standaloneSdk = join(standalone, "sdk")
        const releaseCache = join(standalone, "release-cache")
        const output = join(standalone, "sysroot")
        mkdirSync(standalonePkg, { recursive: true })
        mkdirSync(join(standaloneSdk, "bin"), { recursive: true })
        mkdirSync(releaseCache, { recursive: true })
        execFileSync("tar", ["-xzf", archive, "--strip-components=1", "-C", standalonePkg])
        writeFileSync(
          join(standaloneSdk, "VERSION"),
          "35.0+m\nwasi-libc: 1b72a152edb3\nllvm: 5b10d2d74929\n",
        )
        writeFileSync(join(standaloneSdk, "bin/clang"), "#!/bin/sh\n", { mode: 0o755 })
        const tarEntries = wasiSysrootOutputs()
          .map((rel) => ({
            path: `sysroot/${rel}`,
            bytes: Buffer.from(`standalone:${rel}\n`),
            mode: 0o644,
          }))
          .concat([
            {
              path: "sysroot/share/wasm32-wasip1/sysroot-outputs.txt",
              bytes: Buffer.from(`${wasiSysrootOutputs().join("\n")}\n`),
              mode: 0o644,
            },
          ])
        const sysrootTarGz = createDeterministicTarGz(tarEntries)
        const sysrootSha = createHash("sha256").update(sysrootTarGz).digest("hex")
        const pinPath = join(standalonePkg, "scripts/wasi-libc.json")
        const pin = JSON.parse(readFileSync(pinPath, "utf8")) as {
          repository: string
          tag: string
          sysroots: Record<string, { asset: string; sha256: string }>
        }
        const sysroot = { ...pin.sysroots["wasm32-wasip1"]!, sha256: sysrootSha }
        const patchedPin = { ...pin, sysroots: { ...pin.sysroots, "wasm32-wasip1": sysroot } }
        writeFileSync(pinPath, `${JSON.stringify(patchedPin, null, 2)}\n`)
        const tarPath = join(standalone, "fixture-sysroot.tar.gz")
        writeFileSync(tarPath, sysrootTarGz)
        const fetchLog = join(standalone, "fetch-log.json")
        const preloadPath = join(standalone, "fetch-preload.mjs")
        const assetName = sysroot.asset
        const apiUrl = `https://api.github.com/repos/${patchedPin.repository}/releases/tags/${patchedPin.tag}`
        const assetApiUrl = `https://api.github.com/repos/${patchedPin.repository}/releases/assets/99`
        const signedUrl = "https://release-assets.githubusercontent.com/waffle-sysroot?sig=test"
        writeFileSync(
          preloadPath,
          `import { readFileSync, writeFileSync } from "node:fs";
const log = [];
globalThis.fetch = async (input, init) => {
  const url = String(input);
  const auth = new Headers(init?.headers).get("authorization");
  log.push({ url, auth });
  writeFileSync(${JSON.stringify(fetchLog)}, JSON.stringify(log));
  if (url === ${JSON.stringify(apiUrl)}) {
    return Response.json({ assets: [{ name: ${JSON.stringify(assetName)}, url: ${JSON.stringify(assetApiUrl)} }] });
  }
  if (url === ${JSON.stringify(assetApiUrl)}) {
    return new Response(null, { status: 302, headers: { location: ${JSON.stringify(signedUrl)} } });
  }
  if (url === ${JSON.stringify(signedUrl)}) {
    return new Response(readFileSync(${JSON.stringify(tarPath)}));
  }
  return new Response("unexpected url: " + url, { status: 404 });
};
`,
        )
        execFileSync("bash", [join(standalonePkg, "scripts/build-wasi-libc.sh"), output], {
          cwd: standalone,
          env: {
            ...process.env,
            WASI_SDK_PATH: undefined,
            PATH: join(standaloneSdk, "bin") + ":" + process.env.PATH,
            WASI_LIBC_SCRATCH_ROOT: standalone,
            CI_RELEASE_CACHE: releaseCache,
            GITHUB_ACTIONS: "true",
            GITHUB_TOKEN: "fixture-token",
            WAFFLE_WASI_LIBC_ARCHIVE: "",
            NODE_OPTIONS: `--import=${preloadPath}`,
          },
          stdio: "pipe",
        })
        assert.equal(hasSysrootOutputs(output), true)
        assert.equal(
          readFileSync(join(output, "lib/wasm32-wasip1/libc.a"), "utf8"),
          "standalone:lib/wasm32-wasip1/libc.a\n",
        )
        const requests = JSON.parse(readFileSync(fetchLog, "utf8")) as Array<{
          url: string
          auth: string | null
        }>
        assert.deepEqual(requests, [
          { url: apiUrl, auth: "Bearer fixture-token" },
          { url: assetApiUrl, auth: "Bearer fixture-token" },
          { url: signedUrl, auth: null },
        ])
        assert.equal(existsSync(join(standalone, "tools")), false)
      } finally {
        rmSync(standalone, { recursive: true, force: true })
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  },
  testCap(17),
)

function workspaceFixture(scratch: string, name: string, tracked: readonly string[]): string {
  const installed = join(scratch, "packages/waffle")
  mkdirSync(join(installed, "tooling/program"), { recursive: true })
  mkdirSync(join(scratch, "tools"))
  writeFileSync(join(scratch, "package.json"), JSON.stringify({ name, private: true }))
  execFileSync("git", ["init", "--quiet"], { cwd: scratch })
  for (const file of tracked) {
    mkdirSync(dirname(join(scratch, file)), { recursive: true })
    writeFileSync(join(scratch, file), "")
  }
  execFileSync("git", ["add", "--"].concat("package.json", tracked), { cwd: scratch })
  execFileSync(
    "git",
    [
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "--quiet",
      "-m",
      "workspace",
    ],
    { cwd: scratch },
  )
  writeToolSources(join(scratch, "tools"), (file) => "source " + file)
  for (const file of waylandSdkSources) {
    const target = join(scratch, "tools/wayland-sdk", file)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, "wayland " + file)
  }
  return installed
}

const SOURCES = [
  "crates/kernel/Cargo.toml",
  "crates/wafflify/Cargo.toml",
  "packages/waffle/prepare.ts",
]

test(
  "a checkout of the repository packages its own tool sources, whatever its remotes are",
  async () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-tool-canonical-"))
    try {
      const installed = workspaceFixture(scratch, "waffle-monorepo", SOURCES)
      const staged = join(installed, "tooling/program")
      await packageProgramTools(installed, async () => {})
      for (const file of programToolSources)
        assert.equal(readFileSync(join(staged, file), "utf8"), "source " + file)
      for (const file of waylandSdkSources)
        assert.equal(readFileSync(join(staged, "wayland-sdk", file), "utf8"), "wayland " + file)
      const receipt = JSON.parse(readFileSync(join(staged, "program-transformer.json"), "utf8"))
      assert.match(receipt.commit, /^[a-f0-9]{40}$/)
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  },
  testCap(3),
)

test.each([
  { name: "consumer", tracked: SOURCES },
  { name: "waffle-monorepo", tracked: [] },
  // The package itself has this one.
  { name: "waffle-monorepo", tracked: ["packages/waffle/prepare.ts"] },
])(
  "workspace-shaped consumers preserve packaged tools (%j)",
  async ({ name, tracked }) => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-tool-workspace-"))
    try {
      const installed = workspaceFixture(scratch, name, tracked)
      const staged = join(installed, "tooling/program")
      writeToolSources(staged, (file) => "packaged " + file)
      const metadata = join(staged, "program-transformer.json")
      const receipt = '{"commit":"' + "a".repeat(40) + '"}\n'
      writeFileSync(metadata, receipt)
      writeFileSync(join(staged, "wasi-command.mjs"), "// packaged runner")
      writeFileSync(join(staged, "rust-sdk.tar.gz"), "packaged SDK")
      await packageProgramTools(installed)
      for (const file of programToolSources)
        assert.equal(readFileSync(join(staged, file), "utf8"), "packaged " + file)
      assert.equal(readFileSync(metadata, "utf8"), receipt)
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  },
  testCap(3),
)
