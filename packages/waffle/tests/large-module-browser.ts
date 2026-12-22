import { ADMITTED_CACHE_PREFIX } from "../interrupt/admitted-store.js"
import { wafflifyPages } from "../interrupt/wafflify-prepare.js"
import { PAGE_BYTES } from "../memory/wasm-pages.js"
import { ProcessExitKind } from "../proc/types.js"
import { createRuntime } from "../runtime.js"
import { createWafflifyTestRuntime } from "./helpers/wafflify-runtime.js"
import { until } from "./interrupt-browser-control.js"
import { runtimeHostEntries } from "./runtime-host-entries.js"

export const LARGE_PROGRAM_PATH = "/large.wasm"
const INSTALLED_PATH = "/bin/large"
const STAGE_PREFIX = "waffle:program:"
const STORE_PUT_LIMIT_MS = 120_000
const workers = {
  fs: "/" + runtimeHostEntries.fs,
  preview1: "/" + runtimeHostEntries.preview1,
  processOwner: "/" + runtimeHostEntries.processOwner,
  notification: "/" + runtimeHostEntries.notification,
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function stages() {
  return performance
    .getEntriesByType("measure")
    .filter((entry) => entry.name.startsWith(STAGE_PREFIX))
    .map((entry) => ({
      name: entry.name.slice(STAGE_PREFIX.length),
      ms: Math.round(entry.duration),
      detail: entry instanceof PerformanceMeasure ? entry.detail : null,
    }))
}

/** Installs the program in a fresh runtime's filesystem and launches it twice. */
async function launch({ tool }: { tool: boolean }) {
  performance.clearMeasures()
  const fetched = performance.now()
  const response = await fetch(LARGE_PROGRAM_PATH)
  check(response.ok, `program HTTP ${response.status}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  const fetchMs = performance.now() - fetched
  const construct = tool ? createWafflifyTestRuntime : createRuntime
  const runtime = construct({ workers, filesystem: { storage: "memory" } })
  try {
    const installed = performance.now()
    await runtime.filesystem.writeFile(INSTALLED_PATH, bytes, { mode: 0o755 })
    const installMs = performance.now() - installed
    const launches = []
    for (let index = 0; index < 2; index++) {
      const started = performance.now()
      const result = await runtime.run(INSTALLED_PATH)
      check(
        result.exit?.kind === ProcessExitKind.EXITED && result.exit.code === 0,
        `launch ${index + 1}: ${JSON.stringify(result.exit)}`,
      )
      launches.push(Math.round(performance.now() - started))
    }
    const admissions = stages().filter((stage) => stage.name === "admit").length
    if (admissions)
      await until(
        () => stages().some((stage) => stage.name === "store-put"),
        "admitted put",
        STORE_PUT_LIMIT_MS,
      )
    return {
      bytes: bytes.byteLength,
      toolMemoryBytes: tool ? wafflifyPages(bytes) * PAGE_BYTES : null,
      fetchMs: Math.round(fetchMs),
      installMs: Math.round(installMs),
      launchMs: launches,
      stages: stages(),
    }
  } finally {
    await runtime.dispose()
  }
}

async function clear() {
  for (const name of await caches.keys())
    if (name.startsWith(ADMITTED_CACHE_PREFIX)) await caches.delete(name)
}

/** @browserEntry */
export const largeModuleHarness = { launch, clear }
