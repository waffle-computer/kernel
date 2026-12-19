import { createRuntime } from "../index.js"
import { Signal } from "../proc/types.js"

const decoder = new TextDecoder()

interface LazySigintBrowserReport {
  readonly exitCode: number | null
  readonly stdout: string
  readonly materializerAborted: boolean
}

/**
 * @browserEntry Exercises the production `supervisePathWaits` path inside a real browser runtime
 * Worker by delivering a handled `SIGINT` while a guest is parked in `path_filestat_get` on a lazy
 * path.
 */
export async function lazySigintBrowserCase(): Promise<LazySigintBrowserReport> {
  const response = await fetch("/lazy-sigint-guest.wasm")
  if (!response.ok) throw new Error(`Failed to fetch guest wasm: ${response.status}`)
  const wasm = new Uint8Array(await response.arrayBuffer())
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    workers: {
      fs: "/fs-worker.js",
      processOwner: "/process-owner-worker.js",
      preview1: "/preview1-worker.js",
      notification: "/notification-worker.js",
    },
  })
  const parked = Promise.withResolvers<void>()
  const aborted = Promise.withResolvers<void>()
  let materializerAborted = false
  try {
    await runtime.filesystem.ready()
    await runtime.filesystem.mkdirp("/bin")
    await runtime.filesystem.writeFile("/bin/lazy-sigint", wasm, { mode: 0o755 })

    const reg = runtime.filesystem.registerLazyPaths(
      { prefixes: ["/lazy/sigint-target"] },
      async (_path, signal) => {
        signal.addEventListener(
          "abort",
          () => {
            materializerAborted = true
            aborted.resolve()
          },
          { once: true },
        )
        parked.resolve()
        await new Promise<void>(() => {})
      },
    )
    try {
      const child = runtime.spawn("/bin/lazy-sigint", [])
      await parked.promise
      await child.signal(Signal.SIGINT)
      await aborted.promise
      const result = await child.result
      return {
        exitCode: result.exit?.kind === "exited" ? result.exit.code : null,
        stdout: decoder.decode(result.stdout.bytes),
        materializerAborted,
      }
    } finally {
      reg.dispose()
    }
  } finally {
    await runtime.dispose()
  }
}
