import { loadContinuationHost } from "./continuation-fork-assets.js"
import { CONTINUATION_DEADLINE_MS } from "./continuation-fork-cases.js"
import { continuationCases } from "./continuation-fork-matrix.js"
import { runtimeHostEntries } from "./runtime-host-entries.js"

const RETIREMENT_POLL_MS = 20
let host: ReturnType<typeof loadContinuationHost> | undefined

async function readAsset(file: string) {
  const response = await fetch(`/${file}`)
  if (!response.ok) throw new Error(`${file}: HTTP ${response.status}`)
  return new Uint8Array(await response.arrayBuffer())
}

async function waitForRetirement() {
  const deadline = performance.now() + CONTINUATION_DEADLINE_MS
  for (;;) {
    const { held, pending } = await navigator.locks.query()
    if (!held || !pending) throw new Error("Missing Web Lock inventory")
    if (!held.length && !pending.length) return
    if (performance.now() >= deadline)
      throw new Error(`Residual lifetime locks: ${JSON.stringify({ held, pending })}`)
    await new Promise((resolve) => setTimeout(resolve, RETIREMENT_POLL_MS))
  }
}

/** @browserEntry One case per evaluation, with the prepared modules shared only within this page. */
export async function runContinuation(name: string) {
  if (!crossOriginIsolated || !navigator.locks || !globalThis.SharedArrayBuffer)
    throw new Error(
      "Continuation tests require cross-origin isolation, Web Locks and shared memory",
    )
  const entry = continuationCases.find((candidate) => candidate.name === name)
  if (!entry) throw new Error(`Unknown continuation case ${name}`)
  host ??= loadContinuationHost(
    {
      fs: "/" + runtimeHostEntries.fs,
      notification: "/" + runtimeHostEntries.notification,
      preview1: "/" + runtimeHostEntries.preview1,
      processOwner: "/" + runtimeHostEntries.processOwner,
    },
    readAsset,
  )
  await entry.run(await host)
  await waitForRetirement()
}
