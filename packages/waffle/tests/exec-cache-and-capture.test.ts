import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { CommandContinuation } from "../browser/worker/continuation.js"
import { loadWorkerLibcProfile } from "../browser/worker/dependencies.js"
import { installWorkerLibcProfile } from "../browser/worker/process-bindings.js"
import { moduleNeedsFilesystemExtension } from "../core/wasi.js"
import { InterruptProfile } from "../core/interrupt-profile.js"
import { ADMITTED_STORE_LIMITS } from "../interrupt/admitted-store.js"
import {
  BOUNDED_MAX_RETAINED_BYTES,
  compileInterruptibleOwned,
  compileInterruptibleRevision,
  InterruptModuleCache,
  type WafflifyBinding,
} from "../interrupt/loader-internal.js"
import * as declarationsModule from "../memory/declarations.js"
import * as loaderInternalModule from "../interrupt/loader-internal.js"
import { declareSharedMemoryPlatform } from "../memory/platform.js"
import { bytes } from "../memory/reservations.js"
import type { ExecutableLeaseHandle } from "../proc/registry.js"
import { createRuntime, runtimeCompilerBinding } from "../runtime.js"
import { memoizeLoad } from "../core/control/memoize-load.js"
import { compileLeasedWasm } from "../runtime/program-definition.js"
import { splitGraph } from "../tooling/runtime-size.js"
import { guestModule } from "./fixtures/publication-wasm.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"
import { createPathOpenHost } from "./fixtures/wasi-path-open-host.js"
import { swapGlobalWorker, useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { TestVfs } from "./vfs-test-fs.js"

const PACKAGE_ROOT = resolve(import.meta.dir, "..")
const OLD_CAPACITY = 16
const DISTINCT_BINARIES = 32
const UNIQUE_KEY_PREFIX = `slice1-round-robin-${Date.now()}`

useGlobalWorkerRestore(afterEach)
afterEach(() => mock.restore())

/** Minimal valid Wasm module with a distinct custom section byte per `id`. */
function distinctWasm(id: number): Uint8Array<ArrayBuffer> {
  return new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 0, 3, 1, 120, id & 0xff])
}

interface CountingLease extends ExecutableLeaseHandle {
  reads: number
}

function createCountingLease(scope: string, id: number, reusable = true): CountingLease {
  const bytes = distinctWasm(id)
  const lease: CountingLease = {
    path: `/${scope}/bin-${id}.wasm`,
    fileIdentity: `${scope}:inode-${id}`,
    contentVersion: "1",
    size: bytes.byteLength,
    reusable,
    prefix: bytes,
    reads: 0,
    retain() {},
    release() {},
    async readAll() {
      lease.reads++
      return new Uint8Array(bytes)
    },
  }
  return lease
}

async function runCapacityPass(
  cache: InterruptModuleCache,
  reads: number[],
): Promise<WebAssembly.Module[]> {
  const out: WebAssembly.Module[] = []
  for (let id = 0; id < DISTINCT_BINARIES; id++) {
    const bytes = distinctWasm(id)
    out.push(
      await cache.compileRevision(
        `old-cap:${id}`,
        bytes.byteLength,
        async () => {
          reads[id] = reads[id]! + 1
          return bytes
        },
        () => InterruptProfile.Ordinary,
        { reusable: true },
      ),
    )
  }
  return out
}

test("32 distinct reusable VFS binaries hit 100% on second round-robin pass (would fail at capacity 16)", async () => {
  const assertLive = () => {}
  const defaultLeases = Array.from({ length: DISTINCT_BINARIES }, (_, id) =>
    createCountingLease(`${UNIQUE_KEY_PREFIX}-default`, id, true),
  )
  const firstPassDefault: WebAssembly.Module[] = []
  for (const lease of defaultLeases) {
    firstPassDefault.push(await compileLeasedWasm(lease, assertLive))
  }
  expect(defaultLeases.every((lease) => lease.reads === 1)).toBe(true)

  const digest = spyOn(crypto.subtle, "digest")
  const compile = spyOn(WebAssembly, "compile")
  for (let id = 0; id < DISTINCT_BINARIES; id++) {
    const second = await compileLeasedWasm(defaultLeases[id]!, assertLive)
    expect(second).toBe(firstPassDefault[id]!)
    expect(defaultLeases[id]!.reads).toBe(1)
  }
  expect(digest).not.toHaveBeenCalled()
  expect(compile).not.toHaveBeenCalled()
  digest.mockRestore()
  compile.mockRestore()

  // Same check for an explicit runtime compiler binding (both bounded and unbounded).
  for (const bounded of [false, true]) {
    const binding: WafflifyBinding = { bounded }
    const leases = Array.from({ length: DISTINCT_BINARIES }, (_, id) =>
      createCountingLease(`${UNIQUE_KEY_PREFIX}-bound-${bounded}`, id, true),
    )
    const firstPass: WebAssembly.Module[] = []
    for (const lease of leases) {
      firstPass.push(await compileLeasedWasm(lease, assertLive, binding))
    }
    expect(binding.cache?.retainedByteLimit).toBe(
      bounded ? BOUNDED_MAX_RETAINED_BYTES : ADMITTED_STORE_LIMITS.maxTotalBytes,
    )
    const boundDigest = spyOn(crypto.subtle, "digest")
    const boundCompile = spyOn(WebAssembly, "compile")
    for (let id = 0; id < DISTINCT_BINARIES; id++) {
      expect(await compileLeasedWasm(leases[id]!, assertLive, binding)).toBe(firstPass[id]!)
      expect(leases[id]!.reads).toBe(1)
    }
    expect(boundDigest).not.toHaveBeenCalled()
    expect(boundCompile).not.toHaveBeenCalled()
    boundDigest.mockRestore()
    boundCompile.mockRestore()
  }

  // Negative control: at the previous capacity of 16, round-robin over 32 binaries thrashes 100%.
  const oldCache = new InterruptModuleCache(OLD_CAPACITY, null)
  const oldReads = Array.from({ length: DISTINCT_BINARIES }, () => 0)
  const oldFirst = await runCapacityPass(oldCache, oldReads)
  const oldDigest = spyOn(crypto.subtle, "digest")
  const oldCompile = spyOn(WebAssembly, "compile")
  const oldSecond = await runCapacityPass(oldCache, oldReads)
  expect(oldReads.every((count) => count === 2)).toBe(true)
  expect(oldDigest).toHaveBeenCalledTimes(DISTINCT_BINARIES)
  expect(oldCompile).toHaveBeenCalledTimes(DISTINCT_BINARIES)
  expect(oldSecond[0]).not.toBe(oldFirst[0])
})

test("capture.ts has no circular import with continuation.ts and bundles eagerly into continuation without affecting non-forking workers", async () => {
  const captureSource = readFileSync(resolve(PACKAGE_ROOT, "browser/worker/capture.ts"), "utf8")
  const continuationSource = readFileSync(
    resolve(PACKAGE_ROOT, "browser/worker/continuation.ts"),
    "utf8",
  )
  expect(captureSource).not.toMatch(/["']\.\/continuation\.(?:js|ts)["']/)
  expect(continuationSource).not.toContain('import("./capture')
  expect(continuationSource).toContain('from "./capture.js"')

  // CommandContinuation.complete is synchronous (no lazy dynamic import on first fork).
  expect(CommandContinuation.prototype.complete.constructor.name).toBe("Function")

  const workerGraph = await splitGraph(["browser/preview1-worker.ts"], PACKAGE_ROOT)
  const nonForkingChunks = workerGraph.flowChunks(["browser/worker.ts"])
  const nonForkingInputs = new Set<string>()
  for (const chunk of nonForkingChunks) {
    for (const input of workerGraph.inputs(chunk)) nonForkingInputs.add(input)
  }
  expect(nonForkingInputs.has("browser/worker/continuation.ts")).toBe(false)
  expect(nonForkingInputs.has("browser/worker/capture.ts")).toBe(false)
  expect(nonForkingInputs.has("browser/worker/continuation-types.ts")).toBe(false)

  const continuationChunks = workerGraph.flowChunks([
    "browser/worker.ts",
    "browser/worker/continuation.ts",
  ])
  const continuationInputs = new Set<string>()
  for (const chunk of continuationChunks) {
    for (const input of workerGraph.inputs(chunk)) continuationInputs.add(input)
  }
  expect(continuationInputs.has("browser/worker/capture.ts")).toBe(true)
  expect(continuationInputs.has("browser/worker/continuation-types.ts")).toBe(true)
})

test("loadWorkerLibcProfile matches Wasi.needsFilesystemExtension and respects post-await checkActive", async () => {
  const fs = new TestVfs()
  const host = createPathOpenHost(fs)
  try {
    const plainModule = await WebAssembly.compile(distinctWasm(0))
    const coreFsModule = guestModule("runtime_fs", [
      { name: "path_permissions_get", parameters: ["i32", "i32", "i32", "i32", "i32"] },
    ])
    const profileModule = guestModule("runtime_fs", [{ name: "umask", parameters: ["i32", "i32"] }])

    expect(moduleNeedsFilesystemExtension(plainModule)).toBe(false)
    expect(host.wasi.needsFilesystemExtension(plainModule)).toBe(false)
    expect(loadWorkerLibcProfile(plainModule)).toBeUndefined()

    expect(moduleNeedsFilesystemExtension(coreFsModule)).toBe(false)
    expect(host.wasi.needsFilesystemExtension(coreFsModule)).toBe(false)
    expect(loadWorkerLibcProfile(coreFsModule)).toBeUndefined()

    expect(moduleNeedsFilesystemExtension(profileModule)).toBe(true)
    expect(host.wasi.needsFilesystemExtension(profileModule)).toBe(true)
    const preloaded = loadWorkerLibcProfile(profileModule)
    expect(preloaded).toBeDefined()

    // A failing post-await liveness check must abort before installing the profile.
    const abort = new Error("worker retired")
    await expect(
      installWorkerLibcProfile(
        host.wasi,
        profileModule,
        () => {
          throw abort
        },
        undefined,
        preloaded,
      ),
    ).rejects.toBe(abort)
    expect(host.wasi.needsFilesystemExtension(profileModule)).toBe(true)

    // With a live checkActive, installation completes using the preloaded module.
    let checks = 0
    await installWorkerLibcProfile(
      host.wasi,
      profileModule,
      () => {
        checks++
      },
      undefined,
      preloaded,
    )
    expect(checks).toBe(1)
    expect(host.wasi.needsFilesystemExtension(profileModule)).toBe(false)
  } finally {
    host.wasi.descriptors.dispose()
    fs.close()
  }
})

test("memoizeLoad recovers after a transient rejection and shares one settled promise across calls", async () => {
  let calls = 0
  let releaseRetry: (() => void) | undefined
  const expected = { ready: true }
  const load = memoizeLoad<typeof expected>(() => {
    calls++
    if (calls === 1) return Promise.reject(new Error("transient import failure"))
    return new Promise((resolve) => {
      releaseRetry = () => resolve(expected)
    })
  })

  await expect(load()).rejects.toThrow("transient import failure")
  expect(calls).toBe(1)

  const second = load()
  const third = load()
  expect(calls).toBe(2)
  expect(second).toBe(third)
  releaseRetry!()
  expect(await second).toBe(expected)

  // Subsequent warm calls reuse the exact settled promise without invoking load again.
  expect(load()).toBe(second)
  expect(await load()).toBe(expected)
  expect(calls).toBe(2)
})

test("disposing a bounded runtime releases its compiler cache even with a retained closed terminal handle and blocks late reattachment", async () => {
  const KernelWorker = kernelWorkerClass({ seed: ["/app"] })
  swapGlobalWorker(class extends KernelWorker {})
  const boundedPlatform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(512 * 1024 * 1024),
    counts: { sharedMemory: true, fixedBuffer: true, privateMemory: false },
  })
  const runtime = createRuntime({
    workers: { fs: "https://example.test/filesystem.js" },
    filesystem: { storage: "memory" },
    sharedMemory: boundedPlatform,
  })
  const binding = runtimeCompilerBinding(runtime)
  expect(binding).toBeDefined()
  expect(binding?.bounded).toBe(true)

  // Retain a closed terminal handle (which holds a closure over the runtime) across disposal.
  const closedTerminal = runtime.openTerminal()
  closedTerminal.close()

  let live = true
  const assertLive = () => {
    if (!live) throw new Error("Waffle runtime has been disposed")
  }
  const initialLease = createCountingLease(`${UNIQUE_KEY_PREFIX}-dispose-initial`, 1, true)
  await compileLeasedWasm(initialLease, assertLive, binding)
  expect(binding?.cache).toBeDefined()
  expect(binding?.cache?.retainedByteLimit).toBe(BOUNDED_MAX_RETAINED_BYTES)

  // Start a load that is suspended awaiting compiler helper imports when disposal runs.
  const deferredHelpers =
    Promise.withResolvers<readonly [typeof loaderInternalModule, typeof declarationsModule]>()
  const delayedLease = createCountingLease(`${UNIQUE_KEY_PREFIX}-dispose-delayed`, 2, true)
  const delayedCompile = compileLeasedWasm(
    delayedLease,
    assertLive,
    binding,
    undefined,
    () => deferredHelpers.promise,
  )

  live = false
  await runtime.dispose()

  // Closed terminal handle remains alive, yet the runtime's compiler cache is detached immediately.
  expect(closedTerminal).toBeDefined()
  expect(binding?.disposed).toBe(true)
  expect(binding?.cache).toBeUndefined()

  // Resolving the delayed helper import after disposal must fail and must not reattach a cache.
  deferredHelpers.resolve([loaderInternalModule, declarationsModule])
  await expect(delayedCompile).rejects.toThrow("disposed")
  expect(binding?.cache).toBeUndefined()

  // Direct compiler calls against the disposed binding also refuse to reattach a cache.
  await expect(
    compileInterruptibleOwned(distinctWasm(3), InterruptProfile.Ordinary, undefined, binding),
  ).rejects.toThrow("disposed")
  await expect(
    compileInterruptibleRevision(
      `${UNIQUE_KEY_PREFIX}-after-dispose:4`,
      distinctWasm(4).byteLength,
      async () => distinctWasm(4),
      () => InterruptProfile.Ordinary,
      undefined,
      binding,
    ),
  ).rejects.toThrow("disposed")
  expect(binding?.cache).toBeUndefined()
})
