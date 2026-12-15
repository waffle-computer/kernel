import { createRuntime } from "../runtime.js"
import { bytes, declareSharedMemoryPlatform } from "../memory/reservations.js"
import { gpuPayloadLayout } from "../browser/display/generated/graphics-layout.js"
import { Signal } from "../proc/types.js"
import { runtimeHostEntries } from "./runtime-host-entries.js"

const MODES_32 = [
  "sibling-after-main-open",
  "sibling-opens-and-returns",
  "simultaneous-open",
  "cross-thread-handoff",
  "reader-exclusion",
] as const

const decoder = new TextDecoder()

interface ThreadedGpuBrowserReport {
  readonly adapter: { readonly vendor: string; readonly architecture: string }
  readonly results: Readonly<Record<string, { readonly code: number; readonly stdout: string }>>
  readonly growth: {
    readonly code: number
    readonly stdout: string
    readonly actualMaximumPages: number
  }
  readonly pauseSignaled: {
    readonly kind: string
    readonly connections: number
  }
  readonly lazyNonGpu: {
    readonly code: number
    readonly gpuServiceFetched: boolean
    readonly gpuArenas: number
  }
  readonly debtBytes: number
}

function browserWorkers() {
  return {
    fs: `/${runtimeHostEntries.fs}`,
    processOwner: `/${runtimeHostEntries.processOwner}`,
    preview1: `/${runtimeHostEntries.preview1}`,
    notification: `/${runtimeHostEntries.notification}`,
    display: "/display/service-worker.ts",
  }
}

async function fetchWasm(url: string): Promise<Uint8Array<ArrayBuffer>> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`Failed to fetch ${url}: ${response.status}`)
  return new Uint8Array(await response.arrayBuffer())
}

/** @browserEntry */
export async function runThreadedGpuBrowserSuite(): Promise<ThreadedGpuBrowserReport> {
  const gpuApi = (
    navigator as Navigator & {
      gpu?: {
        requestAdapter(): Promise<{ info?: { vendor?: string; architecture?: string } } | null>
      }
    }
  ).gpu
  const adapter = gpuApi ? await gpuApi.requestAdapter() : null
  if (!adapter) throw new Error("Chromium SwiftShader WebGPU adapter unavailable")
  const adapterInfo = {
    vendor: adapter.info?.vendor ?? "unknown",
    architecture: adapter.info?.architecture ?? "unknown",
  }

  const [wasm32, wasm64, nonGpuWasm] = await Promise.all([
    fetchWasm("/threaded-gpu-32.wasm"),
    fetchWasm("/threaded-gpu-64.wasm"),
    fetchWasm("/threaded-non-gpu.wasm"),
  ])

  // 1. Lazy GPU loading check: threaded non-GPU binary with an active GraphicsSession.
  const lazyRuntime = createRuntime({
    sharedMemory: declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(3 * 1024 ** 3),
      counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
    }),
    workers: browserWorkers(),
    filesystem: { storage: "memory" },
  })
  let lazyNonGpu: ThreadedGpuBrowserReport["lazyNonGpu"]
  try {
    await lazyRuntime.filesystem.mkdirp("/bin")
    await lazyRuntime.filesystem.writeFile("/bin/non-gpu", nonGpuWasm, { mode: 0o755 })
    const lazyDisplay = await lazyRuntime.display()
    const lazySession = lazyDisplay.createGraphicsSession(() => {})
    const res = await lazyRuntime.spawn("/bin/non-gpu", [], { graphics: lazySession }).result
    const gpuArenas = lazyRuntime.sharedMemory
      .snapshot()
      .holders.filter((holder) => holder.declaredBytes === gpuPayloadLayout.byteLength).length
    const gpuServiceFetched = performance
      .getEntriesByType("resource")
      .some((entry) => entry.name.includes("gpu/service"))
    lazyNonGpu = {
      code: res.exit?.code ?? -1,
      gpuServiceFetched,
      gpuArenas,
    }
    lazySession.revoke()
  } finally {
    await lazyRuntime.dispose()
  }

  // 2. Full compiled C pthreads + real WebGPU suite.
  const runtime = createRuntime({
    sharedMemory: declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(3 * 1024 ** 3),
      counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
    }),
    workers: browserWorkers(),
    filesystem: { storage: "memory" },
  })
  try {
    await runtime.filesystem.mkdirp("/bin")
    await runtime.filesystem.writeFile("/bin/threaded-gpu-32", wasm32, { mode: 0o755 })
    await runtime.filesystem.writeFile("/bin/threaded-gpu-64", wasm64, { mode: 0o755 })
    const display = await runtime.display()
    const session = display.createGraphicsSession(() => {})
    const results: Record<string, { code: number; stdout: string }> = {}
    for (const mode of MODES_32) {
      const outcome = await runtime.spawn("/bin/threaded-gpu-32", [mode], { graphics: session })
        .result
      const stdout = decoder.decode(outcome.stdout.bytes)
      const stderr = decoder.decode(outcome.stderr.bytes)
      if (outcome.exit?.kind !== "exited" || outcome.exit.code !== 0) {
        throw new Error(`Mode ${mode} failed: ${JSON.stringify(outcome.exit)} ${stdout} ${stderr}`)
      }
      results[mode] = { code: outcome.exit.code, stdout: stdout.trim() }
    }

    // 3. Opted-in 64 MiB binary growing past 32 MiB + real WebGPU round-trip.
    const growthOutcome = await runtime.spawn("/bin/threaded-gpu-64", ["memory-growth"], {
      graphics: session,
    }).result
    const growthStdout = decoder.decode(growthOutcome.stdout.bytes)
    const growthStderr = decoder.decode(growthOutcome.stderr.bytes)
    if (growthOutcome.exit?.kind !== "exited" || growthOutcome.exit.code !== 0) {
      throw new Error(
        `memory-growth failed: ${JSON.stringify(growthOutcome.exit)} ${growthStdout} ${growthStderr}`,
      )
    }
    const growthBacking = runtime.sharedMemory.snapshot().sharedGuests.at(-1)
    const growth = {
      code: growthOutcome.exit.code,
      stdout: growthStdout.trim(),
      actualMaximumPages: growthBacking?.actualMaximumPages ?? 0,
    }

    // 4. Abrupt SIGINT while sibling holds READER in blocking completions().
    const paused = Promise.withResolvers<void>()
    let pauseText = ""
    const pauseCmd = runtime.spawn("/bin/threaded-gpu-32", ["pause-in-completions"], {
      graphics: session,
      stdout: {
        onChunk: (chunk) => {
          pauseText += decoder.decode(chunk)
          if (pauseText.includes("THREADED_GPU_PAUSED")) paused.resolve()
          return undefined
        },
      },
    })
    await Promise.race([
      paused.promise,
      pauseCmd.result.then((res) => {
        throw new Error(`pause-in-completions exited early: ${JSON.stringify(res)}`)
      }),
    ])
    await pauseCmd.signal(Signal.SIGINT)
    const pauseOutcome = await pauseCmd.result
    session.revoke()
    const debtBytes = runtime.sharedMemory.snapshot().debtBytes
    return {
      adapter: adapterInfo,
      results,
      growth,
      pauseSignaled: {
        kind: pauseOutcome.exit?.kind ?? "none",
        connections: 0,
      },
      lazyNonGpu,
      debtBytes,
    }
  } finally {
    await runtime.dispose()
  }
}
