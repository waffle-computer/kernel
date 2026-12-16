import { expect, onTestFinished, setDefaultTimeout, test } from "bun:test"
import { InterruptProfile } from "../core/interrupt-profile.js"
import { InterruptModuleCache } from "../interrupt/loader.js"
import { loadWafflify, wafflifyPages, WafflifyMemoryError } from "../interrupt/wafflify.js"
import { bytes, declareSharedMemoryPlatform, pages } from "../memory/platform.js"
import { WasmOp } from "../memory/wasm-format.js"
import { PAGE_BYTES } from "../memory/wasm-pages.js"
import { ProcessExitKind } from "../proc/types.js"
import { createRuntime, createWafflifyTestRuntime } from "../runtime.js"
import { assembleWasmModule, I32, wasmName } from "./fixtures/n1-wasm-programs.js"
import { largeCommand, LARGE_MODULE_BYTES } from "./fixtures/scaled-wasm.js"
import { MemoryAdmittedStore } from "./interrupt-admitted-fixture.js"
import { testCap } from "./subprocess-caps.js"
import { WafflifyCacheFixture } from "./wafflify-cache-fixture.js"

// Each test moves hundreds of megabytes through the tool, the loader or a runtime.
setDefaultTimeout(testCap(6))
const command = largeCommand()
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

test.each([
  ["rewriter", createRuntime],
  ["tool", createWafflifyTestRuntime],
] as const)(
  "a program over 100 MB written to the filesystem launches twice with one admission (%s)",
  async (_, construct) => {
    const runtime = construct({ filesystem: { storage: "memory" } })
    onTestFinished(() => runtime.dispose())
    await runtime.filesystem.writeFile(path, command, { mode: 0o755 })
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
  const charge = wafflifyPages(command) * PAGE_BYTES
  const runtime = createWafflifyTestRuntime({
    filesystem: { storage: "memory" },
    sharedMemory: declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(charge - PAGE_BYTES),
      counts: { privateMemory: true, sharedMemory: true, fixedBuffer: true },
    }),
  })
  onTestFinished(() => runtime.dispose())
  await runtime.filesystem.writeFile(path, command, { mode: 0o755 })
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
    const first = await loader().compile(command)
    await store.stored
    expect([store.puts, fixture.calls]).toEqual([1, Number(tool)])
    performance.clearMeasures()
    const second = await loader().compile(command)
    expect(second).not.toBe(first)
    expect([store.hits, fixture.calls, admissions()]).toEqual([1, Number(tool), 0])
    expect(WebAssembly.Module.exports(second)).toEqual(WebAssembly.Module.exports(first))
  },
)
