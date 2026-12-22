import { FilesystemStartupStopError } from "../../browser/shared-fs.js"
import { registerSendOrThrowPost } from "../../core/worker-post.js"
import { createRuntime } from "../../index.js"
import { runtimeOpfsIoHost } from "../../vfs/diskfs/opfs-io-host.js"
import { TestOpfsWorker } from "./opfs-worker.js"
import { kernelWorkerClass } from "./runtime-kernel-worker.js"

export const startupPage = import.meta.filename

/** Fail before transferring a port, then refuse as many stop attempts as the test asks for. */
export class FailedStartWorker extends TestOpfsWorker {
  readonly startup = new Error("startup post failed")
  readonly refused = new Error("stop refused")
  readonly posts: string[] = []
  attempts = 0
  failures = Infinity

  override postMessage(message: { type: string }): never {
    this.posts.push(message.type)
    throw this.startup
  }

  override terminate(): void {
    if (++this.attempts <= this.failures) throw this.refused
    super.terminate()
  }
}

// Its post throws before sending anything.
registerSendOrThrowPost(FailedStartWorker.prototype.postMessage)

async function successorBlocked(): Promise<boolean> {
  const Kernel = kernelWorkerClass()
  try {
    const runtime = createRuntime({
      filesystem: { storage: "memory" },
      workers: { fs: () => new Kernel() as unknown as Worker },
    })
    await runtime.dispose()
    return false
  } catch (error) {
    if (error instanceof Error && /live page runtime already owns/.test(error.message)) return true
    throw error
  }
}

// A permanently refused stop keeps the page and its allocator. Probe it in a separate Bun process.
if (import.meta.main) {
  const worker = new FailedStartWorker()
  worker.failures = Number(process.argv[2])
  let failure: unknown
  try {
    createRuntime({
      filesystem: { storage: "opfs" },
      workers: { opfsIo: () => worker.asWorker() },
    })
  } catch (error) {
    failure = error
  }
  const errors = failure instanceof FilesystemStartupStopError ? failure.errors : [failure]
  console.log(
    JSON.stringify({
      posts: worker.posts,
      attempts: worker.attempts,
      terminated: worker.terminated,
      granted: runtimeOpfsIoHost.reservedHandles,
      startupReported: errors[0] === worker.startup,
      stopReported: errors[1] === worker.refused,
      guardHeld: await successorBlocked(),
    }),
  )
}
