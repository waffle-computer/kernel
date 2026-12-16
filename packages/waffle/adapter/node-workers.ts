// Node host for the runtime's service Workers: each `WorkerSource` starts a `worker_threads`
// thread that runs the production Worker entry behind a DOM-shaped Worker object. Only the
// transport differs from the browser; the entries, their policy and their tables are the same.
// Under Bun each source starts Bun's own Worker instead. The runtime proves a Worker's exit on Bun
// by the trusted `close` event Bun's Worker dispatches, and a `worker_threads` thread has none, so
// a threaded guest's stop would wait on its thread images forever.
import { runtimeKernelWorker } from "../browser/shared-fs.js"
import { bunWorkers } from "../core/worker-exit-lock.js"
import { NodeWorker } from "./node-worker.js"

/** Service Worker sources for `createRuntime({ workers })`, plus the threads they started. */
export interface NodeWorkers {
  readonly fs: () => Worker
  readonly processOwner: () => Worker
  readonly preview1: () => Worker
  readonly notification: () => Worker
  /** Threads these sources started that have not exited. */
  readonly running: number
  /** Settles once every thread these sources started so far has exited. */
  exited(): Promise<void>
}

/** Only the private filesystem entry can load the Linux host directory driver. */
const entries = {
  fs: new URL("./node-fs-worker.ts", import.meta.url).href,
  processOwner: import.meta.resolve("@waffle-os/runtime/workers/process-owner"),
  preview1: import.meta.resolve("@waffle-os/runtime/workers/preview1"),
  notification: import.meta.resolve("@waffle-os/runtime/workers/notification"),
} as const

const names: Record<keyof typeof entries, string> = {
  fs: "waffle-fs",
  processOwner: "waffle-process-owner",
  preview1: "waffle-preview1",
  notification: "waffle-notify",
}

/** A started Worker and the promise that settles once its thread has exited. */
interface HostThread {
  readonly worker: Worker
  readonly exited: Promise<void>
}

function nodeThread(entry: string, name: string): HostThread {
  const worker = new NodeWorker(entry, { name })
  return { worker: worker as unknown as Worker, exited: worker.exited }
}

function bunThread(entry: string, name: string): HostThread {
  const worker = new Worker(entry, { type: "module", name })
  const exited = new Promise<void>((resolve) =>
    worker.addEventListener("close", () => resolve(), { once: true }),
  )
  return { worker, exited }
}

const startThread = bunWorkers ? bunThread : nodeThread

/**
 * Worker sources backed by `worker_threads` for one runtime, or by Bun's Worker under Bun. Each
 * call returns independent sources with their own thread accounting; nothing is shared between
 * calls or pooled.
 */
export function nodeWorkers(): NodeWorkers {
  const live = new Set<Promise<void>>()
  const source = (key: keyof typeof entries) => (): Worker => {
    const { worker, exited } = startThread(entries[key], names[key])
    live.add(exited)
    void exited.then(() => live.delete(exited))
    return worker
  }
  return {
    fs: runtimeKernelWorker(source("fs")),
    processOwner: source("processOwner"),
    preview1: source("preview1"),
    notification: source("notification"),
    get running() {
      return live.size
    },
    async exited() {
      await Promise.all(live)
    },
  }
}
