import { createRuntime, type Runtime } from "../runtime.js"
import { bytes, declareSharedMemoryPlatform } from "../memory/reservations.js"

const LARGE_MEMORY_PATH = "/bin/large-memory"
export const LARGE_MEMORY_OK = "LARGE_MEMORY_OK\n"
/** Small enough that a 3.75 GiB maximum cannot fit, as on a phone. */
const LOW_MEMORY_BUDGET_BYTES = 1024 ** 3

interface LargeMemoryOutcome {
  readonly exit: unknown
  readonly stdout: string
  readonly stderr: string
}

export interface LargeMemoryReport {
  /** The default runtime: the guest runs with its whole 3.75 GiB maximum. */
  readonly admitted: LargeMemoryOutcome & { readonly actualMaximumPages: number }
  /** A 1 GiB budget refuses the guest before it starts, leaving no shared guest memory. */
  readonly refused: LargeMemoryOutcome & { readonly sharedGuests: number }
  /** The page and that runtime still work after the refusal. */
  readonly afterRefusal: LargeMemoryOutcome
}

const decoder = new TextDecoder()
const workers = {
  fs: "/fs-worker.js",
  notification: "/notification-worker.js",
  preview1: "/preview1-worker.js",
  processOwner: "/process-owner-worker.js",
} as const

async function install(runtime: Runtime, path: string, wasm: Uint8Array): Promise<void> {
  await runtime.filesystem.mkdirp("/bin")
  await runtime.filesystem.mkdirp("/tmp")
  await runtime.filesystem.writeFile(path, wasm, { mode: 0o755 })
}

async function run(runtime: Runtime, path: string): Promise<LargeMemoryOutcome> {
  const outcome = await runtime.run(path, [], {
    deadlineMs: 120_000,
    stdout: { limitBytes: 4096 },
    stderr: { limitBytes: 4096 },
  })
  return {
    exit: outcome.exit,
    stdout: decoder.decode(outcome.stdout.bytes),
    stderr: decoder.decode(outcome.stderr.bytes),
  }
}

/**
 * @browserEntry Shows that a 1 GiB reservation budget refuses a threaded C guest with a 3.75 GiB
 * shared memory maximum with ENOMEM while the page and runtime keep working, then runs that guest
 * with its whole maximum under the default policy. The refusal runs first: the page-wide ledger
 * keeps a disposed runtime's backing charged until the engine collects it.
 */
export async function runLargeMemoryBrowser(
  large: Uint8Array,
  small: Uint8Array,
): Promise<LargeMemoryReport> {
  const lowMemory = createRuntime({
    sharedMemory: declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(LOW_MEMORY_BUDGET_BYTES),
      counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
    }),
    filesystem: { storage: "memory" },
    workers,
  })
  let refused: LargeMemoryReport["refused"]
  let afterRefusal: LargeMemoryOutcome
  try {
    await install(lowMemory, LARGE_MEMORY_PATH, large)
    await install(lowMemory, "/bin/small", small)
    const outcome = await run(lowMemory, LARGE_MEMORY_PATH)
    refused = { ...outcome, sharedGuests: lowMemory.sharedMemory.snapshot().sharedGuests.length }
    afterRefusal = await run(lowMemory, "/bin/small")
  } finally {
    await lowMemory.dispose()
  }

  const unbounded = createRuntime({ filesystem: { storage: "memory" }, workers })
  try {
    await install(unbounded, LARGE_MEMORY_PATH, large)
    const outcome = await run(unbounded, LARGE_MEMORY_PATH)
    const backing = unbounded.sharedMemory.snapshot().sharedGuests.at(-1)
    const admitted = { ...outcome, actualMaximumPages: backing?.actualMaximumPages ?? 0 }
    return { admitted, refused, afterRefusal }
  } finally {
    await unbounded.dispose()
  }
}
