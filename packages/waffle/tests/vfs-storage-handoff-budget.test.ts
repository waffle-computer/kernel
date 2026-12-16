import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { createRuntime, type Runtime } from "../index.js"
import { installFakeBrowserStorage } from "./fixtures/fake-browser-storage.js"
import { TestOpfsWorker } from "./fixtures/opfs-worker.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

/** The fixed windows a predecessor's handles used to be given: 3 s for meta, 1 s for extents. */
const OLD_META_WINDOW_MS = 3_000
const OLD_EXTENT_WINDOW_MS = 1_000
/** How far past an old window a stale handle stays held. */
const PAST_WINDOW_MS = 250

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const stop of cleanup.splice(0).toReversed())
    await Promise.resolve()
      .then(stop)
      .catch(() => {})
})

function withBrowserStorage() {
  const storage = installFakeBrowserStorage()
  cleanup.push(() => storage.restore())
  return storage
}

type RuntimeOptions = NonNullable<Parameters<typeof createRuntime>[0]>

function namedRootRuntime(name: string, options: Omit<RuntimeOptions, "workers"> = {}): Runtime {
  const Kernel = kernelWorkerClass()
  const runtime = createRuntime({
    filesystem: { storage: "opfs", name },
    workspaceOwnership: { onBusy: "error", reloadGraceMs: 15 },
    ...options,
    workers: {
      fs: () => new Kernel() as unknown as Worker,
      opfsIo: () => new TestOpfsWorker().asWorker(),
    },
  })
  cleanup.push(() => runtime.dispose())
  return runtime
}

/** Fail every sync handle open on `path` as a stale handle would until `release` runs. */
function holdSyncHandle(
  storage: ReturnType<typeof withBrowserStorage>,
  path: string,
): { readonly attempts: () => number; release(): void } {
  let held = true
  let attempts = 0
  storage.hooks.onOpenSyncAccessHandle = (opened) => {
    if (opened !== path) return
    attempts += 1
    if (held) throw new DOMException("held by a stale handle", "NoModificationAllowedError")
  }
  return {
    attempts: () => attempts,
    release: () => {
      held = false
    },
  }
}

function releaseAfter(stale: { release(): void }, ms: number): void {
  const timer = setTimeout(() => stale.release(), ms)
  cleanup.push(() => clearTimeout(timer))
}

test("a stale meta handle held past the old metadata window is waited out and startup succeeds", async () => {
  const storage = withBrowserStorage()
  const stale = holdSyncHandle(storage, "waffle-disks/slow-meta-ws/meta")
  releaseAfter(stale, OLD_META_WINDOW_MS + PAST_WINDOW_MS)
  const runtime = namedRootRuntime("slow-meta-ws")
  await runtime.filesystem.ready()
  expect(stale.attempts()).toBeGreaterThan(1)
  await runtime.filesystem.writeFile("/after-handoff.txt", "ok")
  expect(new TextDecoder().decode(await runtime.filesystem.readFile("/after-handoff.txt"))).toBe(
    "ok",
  )
})

test("a stale e0 handle held past the old extent window is waited out and startup succeeds", async () => {
  const storage = withBrowserStorage()
  const stale = holdSyncHandle(storage, "waffle-disks/slow-extent-ws/e0")
  releaseAfter(stale, OLD_EXTENT_WINDOW_MS + PAST_WINDOW_MS)
  const runtime = namedRootRuntime("slow-extent-ws")
  await runtime.filesystem.ready()
  expect(stale.attempts()).toBeGreaterThan(1)
})
