import { expect, test } from "bun:test"
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, resolve } from "node:path"
import { InterruptProfile } from "../core/interrupt-profile.js"
import { InterruptModuleCache, admittedModuleDiagnostics } from "../interrupt/loader-internal.js"
import { loadWafflify, wafflifyPages, pageWafflify } from "../interrupt/wafflify-prepare.js"
import { WAFFLIFY_INITIAL_PAGES, WAFFLIFY_MAXIMUM_PAGES } from "../memory/wafflify-limits.js"
import { parseModuleMemory } from "../memory/declarations.js"
import { defaultSharedMemoryPlatform, pages } from "../memory/platform.js"
import { SharedMemoryLedger } from "../memory/reservations.js"
import { PAGE_BYTES } from "../memory/wasm-pages.js"
import { buildWafflify } from "../scripts/build-wafflify.js"
import { prepareWafflify, WAFFLIFY_ASSETS } from "../tooling/program-tools-package.js"
import { interruptWorkloadFixture } from "./fixtures/interrupt-browser-workload.js"
import { MemoryAdmittedStore, tickWasm } from "./interrupt-admitted-fixture.js"
import { CHILD_LIMIT_MS, testCap } from "./subprocess-caps.js"

const root = resolve(import.meta.dir, "..")
const modules = [WAFFLIFY_ASSETS.companion, WAFFLIFY_ASSETS.prepare]
const asset = join(root, "interrupt", WAFFLIFY_ASSETS.prepare)
const ordinary = InterruptProfile.Ordinary

const driverExports = [
  "allocate",
  "exhausted",
  "message",
  "message_len",
  "output",
  "output_len",
  "synthesize_companion",
]

test.each([
  { module: WAFFLIFY_ASSETS.companion, added: [] },
  { module: WAFFLIFY_ASSETS.prepare, added: ["process", "synthesize_part"] },
])("$module imports only its private memory, bounded by wasm32", async ({ module, added }) => {
  buildWafflify(root, true)
  const bytes = await Bun.file(join(root, "interrupt", module)).bytes()
  const compiled = await WebAssembly.compile(bytes)
  expect(WebAssembly.Module.imports(compiled)).toEqual([
    { module: "env", name: "memory", kind: "memory" },
  ])
  const functions = WebAssembly.Module.exports(compiled)
    .filter(({ kind }) => kind === "function")
    .map(({ name }) => name)
  expect(functions.toSorted()).toEqual(driverExports.concat(added).toSorted())
  expect(parseModuleMemory(bytes)).toEqual([
    {
      kind: "private",
      origin: "imported",
      initialPages: pages(WAFFLIFY_INITIAL_PAGES),
      maximumPages: pages(WAFFLIFY_MAXIMUM_PAGES),
    },
  ])
})

const pageEntries = [
  "index.ts",
  "kernel/page/disk-worker.ts",
  "kernel/worker/admission/worker.ts",
  "kernel/worker/worker.ts",
]

test("the page and its Workers reach the companion build and never the prepare build", async () => {
  const build = await Bun.build({
    entrypoints: pageEntries.map((entry) => join(root, entry)),
    target: "browser",
    splitting: true,
    metafile: true,
  })
  if (!build.success || !build.metafile) throw new Error("Could not build the page entries")
  const inputs = Object.keys(build.metafile.inputs).map((path) => relative(root, resolve(path)))
  expect(inputs).toContain("interrupt/wafflify.ts")
  expect(inputs).not.toContain("interrupt/wafflify-prepare.ts")
})

test("a standalone package verifies its assets without a Rust workspace", () => {
  const scratch = mkdtempSync(join(tmpdir(), "wafflify-prebuilt-"))
  try {
    mkdirSync(join(scratch, "interrupt"))
    for (const file of [...modules, WAFFLIFY_ASSETS.checksums])
      copyFileSync(join(root, "interrupt", file), join(scratch, "interrupt", file))
    prepareWafflify(scratch)
    for (const module of modules) {
      const copy = join(scratch, "interrupt", module)
      writeFileSync(copy, "corrupt")
      expect(() => prepareWafflify(scratch), module).toThrow(/checksum/)
      copyFileSync(join(root, "interrupt", module), copy)
    }
    prepareWafflify(scratch)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test("only an unprepared miss fetches the driver, with retry and per-call reservation", async () => {
  const ledger = new SharedMemoryLedger(defaultSharedMemoryPlatform)
  const reservations = ledger.openRuntime(defaultSharedMemoryPlatform)
  const charges: number[] = []
  let requests = 0
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      if (++requests === 1) return new Response(null, { status: 404 })
      return new Response(Bun.file(asset), { headers: { "Content-Type": "application/wasm" } })
    },
  })
  try {
    const store = new MemoryAdmittedStore()
    const cache = new InterruptModuleCache(
      4,
      store,
      {},
      {
        symbolDiagnostics: true,
        wafflify: {
          prepare: pageWafflify,
          url: server.url,
          reservations: {
            admit(plan) {
              const ticket = reservations.admit(plan)
              charges.push(reservations.snapshot().reservedBytes)
              return ticket
            },
          },
        },
      },
    )
    const process = await loadWafflify()
    const input = tickWasm()
    const prepared = process(input, ordinary)
    await cache.compile(prepared.bytes, ordinary, { prepared: prepared.receipt })
    expect(requests).toBe(0)
    expect(charges).toEqual([])
    await expect(cache.compile(input)).rejects.toThrow()
    expect(requests).toBe(1)
    const work = interruptWorkloadFixture()
    const [first, second] = await Promise.all([cache.compile(work), cache.compile(input)])
    expect(await cache.compile(input)).toBe(second)
    expect(admittedModuleDiagnostics(second)?.functions).toEqual(prepared.receipt.functions)
    expect(requests).toBe(2)
    expect(store.opens + store.puts).toBe(0)
    const instance = new WebAssembly.Instance(first, { runtime_proc: { __waffle_fatal: () => 1 } })
    const tight = instance.exports.tight as (count: number) => number
    expect(() => tight(100_000)).toThrow(WebAssembly.RuntimeError)
    const malformed = Uint8Array.of(0)
    await expect(cache.compile(malformed)).rejects.toThrow()
    const charged = (source: Uint8Array) => wafflifyPages(source) * PAGE_BYTES
    expect(charges.toSorted()).toEqual([work, input, malformed].map(charged).toSorted())
    expect(reservations.snapshot().reservedBytes).toBe(0)
    expect(requests).toBe(2)
  } finally {
    await server.stop(true)
    reservations.dispose()
  }
})

test("processing owns the exact input view and never reuses a rejected instance", async () => {
  const process = await loadWafflify()
  const source = interruptWorkloadFixture()
  const padded = new Uint8Array(source.length + 2)
  padded.set(source, 1)
  const result = process(padded.subarray(1, -1), ordinary)
  expect(WebAssembly.validate(result.bytes)).toBe(true)
  expect(() => process(result.bytes, ordinary)).toThrow(/__waffle_fatal/)
  expect(process(source, ordinary)).toEqual(result)
})

const artifactScript = "packages/waffle/scripts/build-wafflify.ts"
const pageSource = "packages/waffle/memory/wasm-pages.ts"
const producerInputs = [
  "rust-toolchain.toml",
  "crates/Cargo.toml",
  "crates/Cargo.lock",
  artifactScript,
  "packages/waffle/tooling/built-wasm.ts",
  "packages/waffle/tooling/program-tools-package.ts",
  pageSource,
  "packages/waffle/memory/wafflify-limits.ts",
].concat(
  ["wafflify", "wafflify-cli", "wafflify-wasm"].flatMap((member) => [
    `crates/${member}/Cargo.toml`,
    `crates/${member}/src`,
  ]),
)

function runProducer(checkout: string, args: string[], prebuilt = false) {
  const node = Bun.which("node")
  if (!node) throw new Error("The CI bootstrap requires Node")
  return Bun.spawnSync([node, artifactScript].concat(args), {
    cwd: checkout,
    env: { PATH: checkout, WAFFLE_WAFFLIFY_PREBUILT: prebuilt ? "1" : "0" },
    timeout: CHILD_LIMIT_MS,
    stdout: "pipe",
    stderr: "pipe",
  })
}

function copyProducerInputs(checkout: string) {
  const repository = resolve(root, "../..")
  for (const input of producerInputs)
    cpSync(join(repository, input), join(checkout, input), { recursive: true })
}

test(
  "a cold build distinguishes missing Cargo from a missing C linker",
  () => {
    const checkout = mkdtempSync(join(tmpdir(), "wafflify-build-"))
    try {
      copyProducerInputs(checkout)
      const missing = runProducer(checkout, [])
      expect(missing.exitCode).not.toBe(0)
      expect(missing.stderr.toString()).toContain("Cargo was not found")
      const cargo = "#!/bin/sh\necho 'error: linker `cc` not found' >&2\nexit 1\n"
      writeFileSync(join(checkout, "cargo"), cargo, { mode: 0o755 })
      const failed = runProducer(checkout, [])
      expect(failed.exitCode).not.toBe(0)
      const text = failed.stderr.toString()
      expect(text).toContain("error: linker `cc` not found")
      expect(text).toContain("install a C compiler")
      expect(text).not.toContain("rustup target add")
    } finally {
      rmSync(checkout, { recursive: true, force: true })
    }
  },
  testCap(2),
)

function expectRefusal(checkout: string, reason: RegExp) {
  const refusal = runProducer(checkout, [], true)
  expect(refusal.exitCode).not.toBe(0)
  expect(refusal.stderr.toString()).toMatch(reason)
  expect(refusal.stderr.toString()).not.toContain("Wafflify build failed")
}

function expectChangedInput(checkout: string, path: string, key: string) {
  const file = join(checkout, path)
  const original = readFileSync(file, "utf8")
  writeFileSync(file, original + "\n// changed producer input\n")
  const changed = runProducer(checkout, ["--cache-key"])
  expect(changed.exitCode, path).toBe(0)
  expect(changed.stdout.toString(), path).not.toBe(key)
  expectRefusal(checkout, /input hash/)
  expect(runProducer(checkout, ["--verify"]).exitCode, path).not.toBe(0)
  writeFileSync(file, original)
  expect(runProducer(checkout, ["--verify"]).exitCode, path).toBe(0)
}

test(
  "CI reuses the exact staged artifact without Cargo and refuses incomplete or changed inputs",
  () => {
    const checkout = mkdtempSync(join(tmpdir(), "wafflify-ci-"))
    try {
      const destination = join(checkout, "packages/waffle/interrupt")
      copyProducerInputs(checkout)
      mkdirSync(destination, { recursive: true })
      for (const file of Object.values(WAFFLIFY_ASSETS))
        copyFileSync(join(root, "interrupt", file), join(destination, file))
      const stamp = readFileSync(join(destination, WAFFLIFY_ASSETS.inputHash), "utf8")
      const key = runProducer(checkout, ["--cache-key"])
      expect(key.exitCode).toBe(0)
      expect(key.stdout.toString().trim()).toBe(`key=wafflify-wasm-v1-${stamp}`)
      writeFileSync(join(checkout, "README.md"), "Unrelated source change")
      expect(runProducer(checkout, ["--verify"]).exitCode).toBe(0)
      expect(runProducer(checkout, []).exitCode).toBe(0)
      for (const file of Object.values(WAFFLIFY_ASSETS)) {
        rmSync(join(destination, file))
        expectRefusal(checkout, /ENOENT/)
        copyFileSync(join(root, "interrupt", file), join(destination, file))
      }
      for (const module of modules) {
        writeFileSync(join(destination, module), "wrong module")
        expectRefusal(checkout, /checksum/)
        copyFileSync(join(root, "interrupt", module), join(destination, module))
      }
      expectChangedInput(checkout, pageSource, key.stdout.toString())
      expectChangedInput(checkout, "crates/wafflify-wasm/src/lib.rs", key.stdout.toString())
    } finally {
      rmSync(checkout, { recursive: true, force: true })
    }
  },
  testCap(15),
)
