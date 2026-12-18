import type { createPreview1Runtime } from "./preview1-runtime.js"
import { compileWat } from "./preview1-runtime.js"

export const ARRIVED_EXIT = 47
const HANG_CAP_MS = 10_000

export const arrivedProgram = compileWat(
  "arrived.wat",
  `(module
    (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
    (memory (export "memory") 1)
    (func (export "_start") (call $proc_exit (i32.const ${ARRIVED_EXIT}))))`,
)

export async function until(probe: () => boolean, what: string): Promise<void> {
  const deadline = performance.now() + HANG_CAP_MS
  while (!probe()) {
    if (performance.now() >= deadline) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(5)
  }
}

/** A program at `path` whose download ends only when the test says so. */
export async function lazyProgram(runtime: ReturnType<typeof createPreview1Runtime>, path: string) {
  const program = await arrivedProgram
  /** One signal for every time the download started. It aborts once nobody waits for the file. */
  const downloads: AbortSignal[] = []
  const requested = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const arrival = Promise.withResolvers<void>()
  const wrapUp = Promise.withResolvers<void>()
  runtime.filesystem.registerLazyPaths({ paths: [path] }, async (target, signal) => {
    downloads.push(signal)
    requested.resolve()
    const gone = new Promise<never>((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
    )
    await Promise.race([finish.promise, gone])
    await runtime.filesystem.writeFile(target, program, { mode: 0o755 })
    arrival.resolve()
    await wrapUp.promise
  })
  return {
    downloads,
    requested: requested.promise,
    /** The file arrives. The download itself ends with `finish`. */
    arrive: () => {
      finish.resolve()
      return arrival.promise
    },
    finish: () => {
      finish.resolve()
      wrapUp.resolve()
    },
    /** The server has no such file. */
    fail: () => finish.reject(new Error("not found")),
  }
}
