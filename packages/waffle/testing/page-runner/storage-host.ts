import { join, resolve } from "node:path"
import { OPFS_TEST_PREFIX } from "../storage-allocation.js"
import { opfsStorageTests } from "../storage-browser.js"
import { browserBundle } from "../browser-runner-lifecycle.js"
import { storageWorker, type WorkerRequest } from "./storage-worker.js"
import { storagePolicy } from "./storage-policy.js"
import { storageBudgets } from "./protocol.js"
import type { Driver } from "./driver.js"
import { runPageSuite, type RunOptions, type SuiteAdapter } from "./suite-host.js"
export function storageInventory(
  canClear = false,
): { backend: "opfs"; label: string; id: string }[] {
  return opfsStorageTests("/fs-worker.js", undefined, canClear).map(({ label }) => ({
    backend: "opfs" as const,
    label,
    id: `opfs: ${label}`,
  }))
}
async function storageAssets(): Promise<Record<string, Blob | string>> {
  const root = resolve(import.meta.dir, "..")
  return {
    "/page.js": await browserBundle(join(import.meta.dir, "storage-page.ts")),
    "/storage-browser.js": await browserBundle(join(root, "storage-browser.ts")),
    "/fs-worker.js": await browserBundle(resolve(root, "../browser/fs-worker.ts")),
    "/worker.js": `(${storageWorker.toString()})();`,
  }
}
export const storageAdapter: SuiteAdapter<Extract<WorkerRequest, { kind: "run" }>> = {
  suite: "storage",
  inventory: () =>
    storageInventory().map((item) => ({
      ...item,
      request: (run) => ({
        kind: "run",
        backend: item.backend,
        label: item.label,
        allocationPrefix: `${OPFS_TEST_PREFIX}${run}`,
      }),
    })),
  policy: storagePolicy,
  assets: storageAssets,
  budgets: (selected) => ({
    ...storageBudgets,
    run: (selected + 2) * storageBudgets.group + 120_000,
  }),
}
export const runStorage = (factory: (scratch: string) => Driver, options: RunOptions) =>
  runPageSuite(storageAdapter, factory, options)
