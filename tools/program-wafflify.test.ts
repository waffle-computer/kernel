// The first-party preparation step, run through the native `wafflify process` CLI.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { dirname, relative, resolve } from "node:path"
import { test } from "node:test"
import { InterruptProfile } from "../packages/waffle/core/interrupt-profile.ts"
import { ContinuationAbi } from "../packages/waffle/interrupt/continuation-abi.ts"
import { WAFFLIFY_REVISION } from "../packages/waffle/interrupt/prepared.ts"
import { rewriteInterrupts } from "../packages/waffle/interrupt/rewriter.ts"
import { INTERRUPT_REWRITER_REVISION } from "../packages/waffle/interrupt/rewriter-internal.ts"
import {
  WASM_FATAL_IMPORT,
  WasiThreads,
  WasmImportModule,
  WasmValType,
} from "../packages/waffle/memory/wasm-format.ts"
import { guestModule, i32 } from "./threads-guest-module.ts"
import { cappedWasiFixture } from "./wasi-artifact-fixture.ts"
import {
  createWafflifyPreparation,
  loadWafflifyPreparation,
  runtimeBuildInputs,
  validatePreparedProgram,
  stagedProgramFiles,
  stageProgram,
  type StageProgramOptions,
  stripWasmNames,
} from "./program-build-tools.ts"
import { programBytesIdentity, validateProgramDerivation } from "./program-derivation.ts"
import { linkForkingProgram } from "./program-fork-fixture.ts"
import { singleCallerFixture } from "./program-inline-fixture.ts"
import {
  exportedFunctions,
  header,
  namedWasiFixture,
  section,
  text,
  u32,
} from "./program-symbols-fixture.ts"
import { preparedReference, type WafflifyProcessOperation } from "./program-preparation.ts"
import {
  assertPreparedRevisions,
  cargoExecutable,
  preparedImportsOf,
  preparedReceiptOf,
  wafflifyCacheIdentity,
  wafflifyExecutable,
  wafflifyPreparation,
} from "./program-wafflify.ts"

// Build the native CLI before any test runs; see `wafflifyExecutable`.
wafflifyExecutable()

/** `OPTIMIZING_TIER_MAX_BODY_BYTES` in `crates/wafflify/src/transform.rs`. */
const OPTIMIZING_TIER_BYTES = 100_000

function scratch<T>(run: (directory: string) => T): T {
  const parent = resolve(import.meta.dirname, "../.build")
  mkdirSync(parent, { recursive: true })
  const directory = mkdtempSync(resolve(parent, "wafflify-step-"))
  try {
    return run(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

interface StagedOptions extends Pick<StageProgramOptions, "emitSymbols" | "oneCallerInlineMaxNodes"> {
  readonly continuation?: boolean
}

function staged(
  directory: string,
  input: Uint8Array,
  { continuation = false, ...options }: StagedOptions = {},
) {
  const source = resolve(directory, "input.wasm")
  const output = resolve(directory, "dist/program.wasm")
  mkdirSync(resolve(directory, "dist"), { recursive: true })
  writeFileSync(source, input)
  const verification = continuation ? { forkProfile: ContinuationAbi.fork_profile } : {}
  const receipt = stageProgram(source, output, verification, undefined, {
    ...options,
    prepare: wafflifyPreparation,
  })
  const [optimized, strip, step] = receipt.operations
  assert.ok(optimized && strip && step && receipt.operations.length === 3)
  // The step's operation, as `wafflifyPreparation` records it.
  const prepared = step as WafflifyProcessOperation
  return { receipt, output, bytes: readFileSync(output), optimized, strip, step: prepared }
}

/** Rebind a prepared function import without changing its type or function index. */
function residualIntrinsic(prepared: Uint8Array) {
  const changed = Buffer.from(prepared)
  const offset = changed.indexOf("\x0cruntime_proc\x0bfork_resume")
  assert.ok(offset >= 0)
  changed.write("\x08wafflify\x0fresidual_import", offset)
  assert.ok(WebAssembly.validate(changed))
  return changed
}

/** A program that forks, linked against the real C library and staged. */
function forkFixture(directory: string) {
  const output = resolve(directory, "fork.wasm")
  linkForkingProgram(
    output,
    `#include <stdio.h>
#include <sys/wait.h>
#include <unistd.h>
int main(void) {
  pid_t pid = fork();
  if (pid < 0) return 1;
  if (pid == 0) _exit(42);
  int status = 0;
  if (waitpid(pid, &status, 0) != pid) return 2;
  if (!WIFEXITED(status)) return 3;
  printf("fork ok %d\\n", WEXITSTATUS(status));
  return 0;
}`,
  )
  const source = readFileSync(output)
  assert.doesNotThrow(() => rewriteInterrupts(source))
  return staged(directory, source, { continuation: true })
}

// A cold build downloads and verifies the pinned sysroot before linking the guest.
test("staging a forking program gives it the fork profile", { timeout: 300_000 }, () => {
  const { step } = scratch(forkFixture)
  assert.equal(step.receipt.fork, ContinuationAbi.fork_profile)
})

// Without the limit in `programOptimizationFlags`, `wasm-opt` merges the guest into one body of
// 96,714 bytes, the interrupt pass grows it past the cutoff and staging throws.
test("staging keeps large functions out of their only caller", () => {
  scratch((directory) => {
    const { bytes } = staged(directory, singleCallerFixture())
    assert.ok(bytes.length > OPTIMIZING_TIER_BYTES, "one merged body would cross the cutoff")
  })
})

test("a build can keep smaller functions out of their only caller", () => {
  scratch((directory) => {
    // Each part is below the usual limit, and together they make one body over the cutoff.
    const parts = singleCallerFixture(12)
    const oneCallerInlineMaxNodes = 1_000
    const { receipt, bytes } = staged(directory, parts, { oneCallerInlineMaxNodes })
    validateProgramDerivation(receipt, bytes, undefined, undefined, wafflifyPreparation)
    const refusal =
      /function 1 `_start` has a body of \d{6} bytes, over the .* of 100000 bytes .*`oneCallerInlineMaxNodes` of stageProgram/
    assert.throws(() => staged(directory, parts), refusal)
  })
})

test("both Wafflify backends name the function they refuse, when its name is known", async () => {
  const named = singleCallerFixture(1)
  const stripped = stripWasmNames(named)
  for (const backend of [wafflifyPreparation, await loadWafflifyPreparation()]) {
    assert.throws(() => backend.prepare(stripped, named), /function 2 `part0` has a body of/)
    assert.throws(() => backend.prepare(stripped), /function 2 has a body of/)
  }
})

test("staging prepares the stripped program and publishes its receipt module", () => {
  scratch((directory) => {
    const { receipt, output, bytes, strip, step } = staged(directory, cappedWasiFixture)
    assert.equal(step.operation, wafflifyPreparation.kind)
    assert.equal(step.revision, WAFFLIFY_REVISION)
    assert.equal(step.interruptRevision, INTERRUPT_REWRITER_REVISION)
    assert.deepEqual(step.receipt.source, strip.output)
    assert.deepEqual(step.receipt.output, receipt.output)
    assert.notDeepEqual(receipt.output, strip.output, "instrumentation changes the bytes")
    assert.deepEqual(preparedReceiptOf(receipt), step.receipt)
    validateProgramDerivation(receipt, bytes, undefined, undefined, wafflifyPreparation)
    // Exactly the imports tests that pin a staged program's imports add to the program's own.
    const runtimeProc = (path: string) =>
      WebAssembly.Module.imports(new WebAssembly.Module(readFileSync(path)))
        .filter((entry) => entry.module === WasmImportModule.RuntimeProc)
        .map((entry) => entry.name)
    const own = runtimeProc(resolve(directory, "input.wasm"))
    assert.deepEqual(
      runtimeProc(output).filter((name) => !own.includes(name)),
      preparedImportsOf(receipt),
    )
    assert.deepEqual(
      readdirSync(dirname(output)).toSorted(),
      stagedProgramFiles("program", { prepare: wafflifyPreparation }, 0).toSorted(),
    )
    assert.equal(
      readFileSync(output.replace(/\.wasm$/, "-prepared.ts"), "utf8"),
      preparedReference("program", step.receipt),
    )
  })
})

function guestWithTable(table: Buffer) {
  const header = cappedWasiFixture.subarray(0, 8)
  return Buffer.concat([header, table, cappedWasiFixture.subarray(header.length)])
}

const unbounded = Buffer.from([4, 4, 1, 0x70, 0, 1])

test("both Wafflify backends reject an unbounded output table", async () => {
  const wasm = await loadWafflifyPreparation()
  for (const backend of [wafflifyPreparation, wasm]) {
    assert.throws(() => backend.prepare(guestWithTable(unbounded)), /signal sentinels/)
  }
})

test("matching Wafflify hashes cannot admit an unbounded final table", () => {
  scratch((directory) => {
    const table = Buffer.from([4, 5, 1, 0x70, 1, 1, 2])
    const { receipt, bytes, optimized, strip, step } = staged(directory, guestWithTable(table))
    const start = bytes.indexOf(table)
    assert.ok(start >= 0)
    const changed = Buffer.concat([
      bytes.subarray(0, start),
      unbounded,
      bytes.subarray(start + table.length),
    ])
    assert.ok(WebAssembly.validate(changed))
    const output = programBytesIdentity(changed)
    const forged = { ...step, output, receipt: { ...step.receipt, output } }
    const derivation = { ...receipt, output, operations: [optimized, strip, forged] }
    assert.throws(
      () =>
        validateProgramDerivation(derivation, changed, undefined, undefined, wafflifyPreparation),
      /signal sentinels/,
    )
  })
})

test("the step's validator refuses another tool, rewriter, receipt or profile", () => {
  scratch((directory) => {
    const { receipt, bytes, optimized, strip, step } = staged(directory, cappedWasiFixture)
    const zero = { bytes: 8, sha256: "0".repeat(64) }
    const changes: readonly [string, Record<string, unknown>, RegExp][] = [
      ["tool revision", { revision: WAFFLIFY_REVISION + 1 }, /Rebuild the program/],
      ["rewriter", { interruptRevision: INTERRUPT_REWRITER_REVISION - 1 }, /rewriter revision/],
      ["receipt source", { receipt: { ...step.receipt, source: zero } }, /receipt source/],
      ["receipt output", { receipt: { ...step.receipt, output: zero } }, /receipt output/],
      [
        "receipt profile",
        { receipt: { ...step.receipt, profile: "supervised-thread" } },
        /profile differs/,
      ],
      ["receipt shape", { receipt: { ...step.receipt, fork: "other" } }, /fork profile/],
    ]
    for (const [description, change, pattern] of changes)
      assert.throws(
        () =>
          validateProgramDerivation(
            { ...receipt, operations: [optimized, strip, { ...step, ...change }] },
            bytes,
            undefined,
            undefined,
            wafflifyPreparation,
          ),
        pattern,
        description,
      )
    // The step must instrument: unchanged bytes, or bytes without the interrupt imports, are no
    // preparation at all.
    const unchanged = { ...step, output: step.input }
    assert.throws(
      () => wafflifyPreparation.validate(unchanged, bytes),
      /left the program unchanged/,
    )
    const ordinary = new Uint8Array(cappedWasiFixture)
    assert.throws(
      () => wafflifyPreparation.validate({ ...step }, ordinary),
      /lacks the interrupt instrumentation imports/,
    )
    // A threaded program is supervised: instrumented without the supervised waits, it is refused.
    const unsupervised = guestModule({
      imports: [
        { module: WasiThreads.Module, name: WasiThreads.Spawn, params: [WasmValType.I32] },
        {
          module: WasmImportModule.RuntimeProc,
          name: WASM_FATAL_IMPORT,
          params: [WasmValType.I32],
          result: false,
        },
      ],
    })
    const supervised = { ...step.receipt, profile: InterruptProfile.Supervised }
    assert.throws(
      () => wafflifyPreparation.validate({ ...step, receipt: supervised }, unsupervised),
      /__waffle_wait32 import does not match its supervised-thread profile/,
    )
  })
})

test("a prepared program's symbols bind through the receipt's function map", () => {
  scratch((directory) => {
    const names = ["_start", "outer", "inner_trap"]
    const { receipt, output, bytes } = staged(directory, namedWasiFixture(names), {
      emitSymbols: true,
    })
    const sidecar = readFileSync(output.replace(/\.wasm$/, "-symbols.json"))
    assert.deepEqual(
      readdirSync(dirname(output)).toSorted(),
      stagedProgramFiles(
        "program",
        { prepare: wafflifyPreparation, emitSymbols: true },
        0,
      ).toSorted(),
    )
    validateProgramDerivation(receipt, bytes, undefined, sidecar, wafflifyPreparation)
    const parsed = JSON.parse(sidecar.toString())
    const { functions, source } = preparedReceiptOf(receipt)
    assert.deepEqual(parsed.source, source)
    const sourceOf = (index: number) => {
      const run = functions.find(([first, , count]) => index >= first && index < first + count)
      assert.ok(run, `output function ${index} has a source`)
      return run[1] + index - run[0]
    }
    const exported = exportedFunctions(bytes)
    assert.equal(exported.size, names.length)
    for (const [name, index] of exported)
      assert.equal(
        parsed.names[sourceOf(index) - parsed.importedFunctions],
        names[Number(name.slice(1))],
        name,
      )
  })
})

test("Wasm and CLI staging publish interchangeable programs, symbols and receipts", async () => {
  const prepare = await loadWafflifyPreparation()
  const threaded = guestModule({
    imports: [{ module: WasiThreads.Module, name: WasiThreads.Spawn, params: [WasmValType.I32] }],
  })
  const supervised = prepare.prepare(threaded)
  assert.equal(supervised.operation.receipt.profile, InterruptProfile.Supervised)
  assert.deepEqual(supervised, wafflifyPreparation.prepare(threaded))
  scratch((directory) => {
    const native = staged(directory, namedWasiFixture(["_start", "helper"]), { emitSymbols: true })
    const target = resolve(directory, "wasm")
    mkdirSync(target)
    const path = resolve(target, "program.wasm")
    const receipt = stageProgram(resolve(directory, "input.wasm"), path, {}, undefined, {
      prepare,
      emitSymbols: true,
    })
    const sidecar = readFileSync(resolve(target, "program-symbols.json"))
    validateProgramDerivation(receipt, readFileSync(path), undefined, sidecar, wafflifyPreparation)
    validateProgramDerivation(native.receipt, native.bytes, undefined, sidecar, prepare)
    assert.deepEqual(receipt, native.receipt)
    for (const file of stagedProgramFiles("program", { prepare, emitSymbols: true }, 0))
      assert.deepEqual(
        readFileSync(resolve(target, file)),
        readFileSync(resolve(dirname(native.output), file)),
      )
  })
})

test("a store note recipe produces the native bytes and identifies its added import", async () => {
  const guest = guestModule({
    initialPages: 64,
    imports: [{ module: WasiThreads.Module, name: WasiThreads.Spawn, params: [WasmValType.I32] }],
  })
  const storeNotes = 65536
  const recipe = await loadWafflifyPreparation({ storeNotes })
  const { bytes, operation } = recipe.prepare(guest)
  assert.equal(operation.storeNotes, storeNotes)
  assert.equal(operation.revision, WAFFLIFY_REVISION)
  const imports = preparedImportsOf({ operations: [operation] })
  assert.equal(imports.at(-1), "__waffle_atomic")
  recipe.validate({ ...operation }, bytes)
  assert.throws(
    () => recipe.validate({ ...operation, storeNotes: undefined }, bytes),
    /atomic import/,
  )
  scratch((directory) => {
    const source = resolve(directory, "shared.wasm")
    const output = resolve(directory, "noted.wasm")
    writeFileSync(source, guest)
    execFileSync(wafflifyExecutable(), [
      "process",
      source,
      "-o",
      output,
      "--json",
      "--profile",
      InterruptProfile.Supervised,
      "--store-notes",
      String(storeNotes),
    ])
    assert.deepEqual(new Uint8Array(readFileSync(output)), bytes)
  })
  await assert.rejects(loadWafflifyPreparation({ storeNotes: 2 ** 32 }), /reservation/)
})

const firstReservation = { storeNotes: 65536 }
const secondReservation = { storeNotes: 131072 }

test("store note cache keys separate reservations and preserve the ordinary key", () => {
  const ordinary = wafflifyCacheIdentity()
  const first = wafflifyCacheIdentity(firstReservation)
  const second = wafflifyCacheIdentity(secondReservation)
  assert.notEqual(JSON.stringify(first), JSON.stringify(second))
  assert.deepEqual(first, { ...ordinary, ...firstReservation })
  assert.deepEqual(second, { ...ordinary, ...secondReservation })
  assert.deepEqual(runtimeBuildInputs(firstReservation), {
    ...runtimeBuildInputs(),
    ...firstReservation,
  })
  assert.throws(() => wafflifyCacheIdentity({ storeNotes: 0 }), /reservation/)
})

test("a store note recipe refuses a valid build made for another reservation", async () => {
  const guest = guestModule({
    initialPages: 64,
    mutableI32s: 3,
    imports: [{ module: WasiThreads.Module, name: WasiThreads.Spawn, params: [WasmValType.I32] }],
  })
  const first = await loadWafflifyPreparation(firstReservation)
  const second = await loadWafflifyPreparation(secondReservation)
  const { operation, bytes } = first.prepare(guest)
  const other = second.prepare(guest)
  assert.notDeepEqual(operation.output, other.operation.output)
  first.validate({ ...operation }, bytes)
  second.validate({ ...other.operation }, other.bytes)
  assert.throws(() => second.validate({ ...operation }, bytes), /recipe/)
  assert.throws(() => wafflifyPreparation.validate({ ...operation }, bytes), /recipe/)
  assert.throws(() => second.validate({ ...operation, ...secondReservation }, bytes), /store_notes/)
  const external = createWafflifyPreparation((_input, _profile, address) => {
    assert.equal(address, secondReservation.storeNotes)
    return { wasm: bytes, receipt: operation.receipt }
  }, secondReservation)
  assert.throws(() => external.prepare(guest), /store_notes/)
})

/** A shared command with no pthread entry. Its initial memory need never be allocated. */
function sharedCommand(pages: number) {
  const memory = text("env").concat(text("memory"), [2, 3], u32(pages), u32(pages))
  return Uint8Array.from(
    header.concat(
      section(1, [1, 0x60, 0, 0]),
      section(2, [1].concat(memory)),
      section(3, [1, 0]),
      section(7, [1].concat(text("_start"), [0, 0])),
      section(10, [1, 2, 0, 0x0b]),
      section(0, text("target_features").concat([1, 0x2b], text("atomics"))),
    ),
  )
}

test("offline store note validation binds the recorded address to the exported global", async () => {
  const prepare = await loadWafflifyPreparation(firstReservation)
  scratch((directory) => {
    const source = resolve(directory, "command.wasm")
    const path = resolve(directory, "shared.wasm")
    writeFileSync(source, sharedCommand(64))
    const verification = { sharedMemory: true, sharedMemoryMaximumPages: 64 }
    stageProgram(source, path, verification, undefined, { prepare })
    const derivation = JSON.parse(readFileSync(resolve(directory, "shared-program.json"), "utf8"))
    const bytes = readFileSync(path)
    const { imports } = validatePreparedProgram(derivation, bytes)
    assert.equal(imports.at(-1), "__waffle_atomic")
    const step = derivation.operations.at(-1)
    assert.equal(step.storeNotes, firstReservation.storeNotes)
    step.storeNotes = secondReservation.storeNotes
    assert.throws(() => validatePreparedProgram(derivation, bytes), /store_notes/)
    step.storeNotes = true
    assert.throws(() => validatePreparedProgram(derivation, bytes), /reservation/)
    assert.throws(() => preparedImportsOf(derivation), /reservation/)
  })
})

test("store note validation requires an immutable global with the exported name", async () => {
  const recipe = await loadWafflifyPreparation(firstReservation)
  const { operation, bytes } = recipe.prepare(sharedCommand(64))
  const changed = Buffer.from(bytes)
  const initializer = Buffer.from([0x7f, 0].concat(i32(firstReservation.storeNotes + 16), 0x0b))
  const offset = changed.indexOf(initializer)
  assert.ok(offset >= 0)
  changed[offset + 1] = 1
  assert.ok(WebAssembly.validate(changed))
  assert.throws(() => recipe.validate({ ...operation }, changed), /store_notes must be immutable/)
  const renamed = Buffer.from(bytes)
  const exported = renamed.indexOf("store_notes")
  assert.ok(exported >= 0)
  renamed.write("other_notes", exported)
  assert.ok(WebAssembly.validate(renamed))
  assert.throws(() => recipe.validate({ ...operation }, renamed), /Missing store_notes export/)
})

test("store note addresses above 2 GiB stay unsigned", async () => {
  const high = { storeNotes: 0x8000_0000 }
  const recipe = await loadWafflifyPreparation(high)
  const { operation, bytes } = recipe.prepare(sharedCommand(33_000))
  assert.equal(operation.storeNotes, high.storeNotes)
  recipe.validate({ ...operation }, bytes)
})

test("release refuses a packed program prepared under another wafflify revision", () => {
  scratch((directory) => {
    const { receipt, optimized, strip, step } = staged(directory, cappedWasiFixture)
    const derivation = resolve(directory, "dist/program-program.json")
    const write = (value: unknown) => writeFileSync(derivation, JSON.stringify(value))
    assertPreparedRevisions(directory, "fixture")
    const stale = { ...step.receipt, revision: WAFFLIFY_REVISION + 1 }
    write({ ...receipt, operations: [optimized, strip, { ...step, receipt: stale }] })
    assert.throws(
      () => assertPreparedRevisions(directory, "fixture"),
      /dist\/program-program\.json was prepared by wafflify revision \d+, .*Rebuild fixture/,
    )
    write({ ...receipt, operations: [optimized, strip] })
    assert.throws(
      () => assertPreparedRevisions(directory, "fixture"),
      /prepared by wafflify revision none/,
    )
    write(receipt)
    assertPreparedRevisions(directory, "fixture")
  })
})

test("the step loads the runtime's source under Node, as the family builds run it", () => {
  // Node strips types without transforming them, so the runtime modules the step loads must use
  // erasable syntax only.
  const script = `const { wafflifyCacheIdentity } = await import(${JSON.stringify(
    new URL("./program-wafflify.ts", import.meta.url).href,
  )}); console.log(JSON.stringify(wafflifyCacheIdentity()));`
  const output = execFileSync("node", ["--input-type=module", "--eval", script], {
    encoding: "utf8",
  })
  assert.deepEqual(JSON.parse(output), wafflifyCacheIdentity())
  assert.deepEqual(wafflifyCacheIdentity(), {
    revision: WAFFLIFY_REVISION,
    interruptRevision: INTERRUPT_REWRITER_REVISION,
  })
})

/** A test that builds the CLI cold in a fresh target directory. */
const coldBuild = { timeout: 30 * 60_000 }

test("staging runs the CLI where Cargo built it under a custom CARGO_TARGET_DIR", coldBuild, () => {
  scratch((directory) => {
    const target = resolve(directory, "target")
    const script = `const { wafflifyExecutable, wafflifyPreparation } = await import(${JSON.stringify(
      new URL("./program-wafflify.ts", import.meta.url).href,
    )}); const { cappedWasiFixture } = await import(${JSON.stringify(
      new URL("./wasi-artifact-fixture.ts", import.meta.url).href,
    )}); wafflifyPreparation.prepare(cappedWasiFixture); console.log(wafflifyExecutable());`
    // Build instead of using a prebuilt CLI, so Cargo's own target directory is exercised.
    const inherited = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => name !== "WAFFLIFY_EXECUTABLE"),
    )
    const output = execFileSync(process.execPath, ["--eval", script], {
      encoding: "utf8",
      env: { ...inherited, CARGO_TARGET_DIR: target },
      stdio: ["ignore", "pipe", "inherit"],
    })
    const executable = output.trim().split("\n").at(-1)!
    assert.equal(relative(target, executable).startsWith(".."), false, executable)
    assert.ok(existsSync(executable), executable)
  })
})

test("the CLI's path comes from Cargo's artifact message, not a fixed target directory", () => {
  const messages = [
    JSON.stringify({
      reason: "compiler-artifact",
      target: { name: "wafflify-core" },
      executable: null,
    }),
    JSON.stringify({
      reason: "compiler-artifact",
      target: { name: "wafflify" },
      executable: "/t/release/wafflify",
    }),
    JSON.stringify({ reason: "build-finished", success: true }),
  ].join("\n")
  assert.equal(cargoExecutable(messages, "wafflify"), "/t/release/wafflify")
  assert.throws(() => cargoExecutable(messages, "absent"), /no executable for absent/)
})

test("staging and offline validation reject residual intrinsics even with matching identities", () => {
  scratch((directory) => {
    const { receipt, bytes, optimized, strip, step } = forkFixture(directory)
    const source = resolve(directory, "input.wasm")
    const output = resolve(directory, "bad.wasm")
    const changed = residualIntrinsic(bytes)
    const identity = programBytesIdentity(changed)
    const forged = { ...step, output: identity, receipt: { ...step.receipt, output: identity } }
    const derivation = { ...receipt, output: identity, operations: [optimized, strip, forged] }
    const residual = /Unexpected import wafflify\.residual_import/
    assert.throws(() => validatePreparedProgram(derivation, changed), residual)
    function publish(operation: WafflifyProcessOperation, binary: Uint8Array) {
      const prepare = { ...wafflifyPreparation, prepare: () => ({ operation, bytes: binary }) }
      stageProgram(source, output, { forkProfile: "continuation" }, undefined, { prepare })
    }
    assert.throws(() => publish(forged, changed), residual)
    const plain = { ...step, receipt: { ...step.receipt, fork: null } }
    assert.throws(() => publish(plain, bytes), /Expected continuation fork receipt/)
    assert.equal(existsSync(output), false)
  })
})
