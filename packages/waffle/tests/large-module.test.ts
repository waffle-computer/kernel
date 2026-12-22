import { expect, onTestFinished, setDefaultTimeout, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import wabt from "wabt"
import { InterruptProfile } from "../core/interrupt-profile.js"
import { InterruptModuleCache } from "../interrupt/loader.js"
import { WafflifyMemoryError } from "../interrupt/wafflify.js"
import { loadWafflify, wafflifyPages } from "../interrupt/wafflify-prepare.js"
import { bytes, declareSharedMemoryPlatform, pages } from "../memory/platform.js"
import { WasmOp } from "../memory/wasm-format.js"
import { PAGE_BYTES } from "../memory/wasm-pages.js"
import { ProcessExitKind } from "../proc/types.js"
import { createRuntime } from "../runtime.js"
import { createWafflifyTestRuntime } from "./helpers/wafflify-runtime.js"
import { assembleWasmModule, I32, wasmName } from "./fixtures/n1-wasm-programs.js"
import {
  largeCommand,
  LARGE_MODULE_BYTES,
  paddedCommand,
  withDataSegments,
} from "./fixtures/scaled-wasm.js"
import { MemoryAdmittedStore } from "./interrupt-admitted-fixture.js"
import { testCap } from "./subprocess-caps.js"
import { WafflifyCacheFixture } from "./wafflify-cache-fixture.js"

// Each test moves hundreds of megabytes through the tool, the loader or a runtime.
setDefaultTimeout(testCap(6))
const command = largeCommand()
/** The launch and store tests check how every byte is moved, not how the engine compiles code. */
const padded = paddedCommand()
const ordinary = InterruptProfile.Ordinary
const path = "/bin/large"
const admissions = () => performance.getEntriesByName("waffle:program:admit").length
const MIB = 1024 * 1024

test("the fixture is a valid command over 100 MB", () => {
  expect(command.byteLength).toBeGreaterThanOrEqual(LARGE_MODULE_BYTES)
  expect(WebAssembly.validate(command)).toBe(true)
})

test("the tool prepares a module over 100 MB in the memory sized for it", async () => {
  const process = await loadWafflify()
  const { bytes: output, receipt } = process(command, ordinary)
  expect(receipt.source.bytes).toBe(command.byteLength)
  expect(receipt.output.bytes).toBe(output.byteLength)
  expect(WebAssembly.validate(output)).toBe(true)
})

test("the tool prepares a module whose data section holds several large segments in the memory sized for it", async () => {
  const process = await loadWafflify()
  const command = assembleWasmModule({
    types: [[0x60, 0, 0]],
    imports: [],
    startTypeIndex: 0,
    startFuncIndex: 0,
    body: [0, WasmOp.End],
  })
  // A later segment made a section built by doubling outgrow the memory sized for its input.
  const assets = withDataSegments(command, [40 * MIB, MIB])
  const { bytes: output, receipt } = process(assets, ordinary)
  expect(receipt.source.bytes).toBe(assets.byteLength)
  expect(WebAssembly.validate(output)).toBe(true)
})

test("the tool refuses by name a module its memory cannot hold", async () => {
  const process = await loadWafflify()
  const tight = pages(Math.ceil((2 * command.byteLength) / PAGE_BYTES))
  let exhausted: unknown
  try {
    process(command, ordinary, tight)
  } catch (error) {
    exhausted = error
  }
  expect(exhausted).toBeInstanceOf(WafflifyMemoryError)
  expect((exhausted as WafflifyMemoryError).cause).toBeInstanceOf(WebAssembly.RuntimeError)
  expect((exhausted as WafflifyMemoryError).memoryBytes).toBe(tight * PAGE_BYTES)

  const suspends = assembleWasmModule({
    types: [
      [0x60, 2, I32, I32, 1, I32],
      [0x60, 0, 0],
    ],
    imports: [wasmName("wafflify").concat(wasmName("suspend"), [0, 0])],
    startTypeIndex: 1,
    startFuncIndex: 1,
    body: [0, WasmOp.End],
  })
  // Only the import section and the size count: the fork transform takes 24 times its input.
  const fork = new Uint8Array(180 * MIB)
  fork.set(suspends)
  expect(() => wafflifyPages(fork)).toThrow(WafflifyMemoryError)
  expect(() => wafflifyPages(fork.subarray(0, 160 * MIB))).not.toThrow()
  const plain = new Uint8Array(fork.byteLength)
  plain.set(command.subarray(0, 4096))
  expect(() => wafflifyPages(plain)).not.toThrow()
})

// A driver whose heap has grown past 2 GiB, as the fork transform's does for a 90 MB module.
// It leaves its diagnostic at the first byte above 2 GiB, where a wasm32 pointer is a negative i32.
const highDiagnostic = "refused above 2 GiB"
const highAddress = 2 ** 31
const highPages = highAddress / PAGE_BYTES + 1
const highDriver = `(module
  (import "env" "memory" (memory 1))
  (data $diagnostic "${highDiagnostic}")
  (func (export "allocate") (param i32) (result i32) (i32.const 1024))
  (func (export "process") (param i32) (result i32)
    (drop (memory.grow (i32.sub (i32.const ${highPages}) (memory.size))))
    (memory.init $diagnostic (i32.const ${highAddress}) (i32.const 0) (i32.const ${highDiagnostic.length}))
    (i32.const 0))
  (func (export "message") (result i32) (i32.const ${highAddress}))
  (func (export "message_len") (result i32) (i32.const ${highDiagnostic.length}))
  (func (export "output") (result i32) (i32.const 0))
  (func (export "output_len") (result i32) (i32.const 0))
  (func (export "exhausted") (result i32) (i32.const 0)))`

test("the tool reads results its driver left above 2 GiB", async () => {
  const compiler = await wabt()
  const parsed = compiler.parseWat("driver.wat", highDriver)
  const directory = mkdtempSync(join(tmpdir(), "wafflify-high-"))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  const url = pathToFileURL(join(directory, "driver.wasm"))
  try {
    writeFileSync(url, parsed.toBinary({}).buffer)
  } finally {
    parsed.destroy()
  }
  const process = await loadWafflify(url)
  expect(() => process(new Uint8Array(8), ordinary, pages(highPages))).toThrow(
    new WebAssembly.CompileError(highDiagnostic),
  )
})

test.each([
  ["rewriter", createRuntime],
  ["tool", createWafflifyTestRuntime],
] as const)(
  "a program over 100 MB written to the filesystem launches twice with one admission (%s)",
  async (_, construct) => {
    const runtime = construct({ filesystem: { storage: "memory" } })
    onTestFinished(() => runtime.dispose())
    await runtime.filesystem.writeFile(path, padded, { mode: 0o755 })
    performance.clearMeasures()
    for (const launch of [1, 2]) {
      const result = await runtime.run(path)
      expect(result.exit, `launch ${launch}`).toEqual({
        kind: ProcessExitKind.EXITED,
        code: 0,
        status: 0,
      })
    }
    expect(admissions()).toBe(1)
  },
)

test("a page that cannot afford the tool's memory refuses the launch as out of memory", async () => {
  const charge = wafflifyPages(padded) * PAGE_BYTES
  const runtime = createWafflifyTestRuntime({
    filesystem: { storage: "memory" },
    sharedMemory: declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(charge - PAGE_BYTES),
      counts: { privateMemory: true, sharedMemory: true, fixedBuffer: true },
    }),
  })
  onTestFinished(() => runtime.dispose())
  await runtime.filesystem.writeFile(path, padded, { mode: 0o755 })
  const result = await runtime.run(path)
  expect(result.exit).toMatchObject({ kind: ProcessExitKind.START_FAILED, error: "ENOMEM" })
})

test.each([false, true])(
  "a loader stores a module over 100 MB, and a new loader compiles it from the store (tool %p)",
  async (tool) => {
    const store = new MemoryAdmittedStore()
    const fixture = new WafflifyCacheFixture(store)
    onTestFinished(() => fixture.reservations.dispose())
    const loader = () => (tool ? fixture.cache() : new InterruptModuleCache(4, store))
    const first = await loader().compile(padded)
    await store.stored
    expect([store.puts, fixture.calls]).toEqual([1, Number(tool)])
    performance.clearMeasures()
    const second = await loader().compile(padded)
    expect(second).not.toBe(first)
    expect([store.hits, fixture.calls, admissions()]).toEqual([1, Number(tool), 0])
    expect(WebAssembly.Module.exports(second)).toEqual(WebAssembly.Module.exports(first))
  },
)
