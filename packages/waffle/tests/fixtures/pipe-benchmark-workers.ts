import { WorkerExitObserver } from "../../browser/process-broker/worker-image.js"
import { lifetimeLocks } from "../../core/lifetime.js"
import {
  bunWorkers,
  WorkerLifetimeType,
  type WorkerLifetimeReply,
} from "../../core/worker-exit-lock.js"
import { withinProgressLimit } from "../progress-limit.js"
import { PipeBenchmarkGate, PipeBenchmarkSignal } from "./pipe-benchmark-gate.js"
import type { PipeBenchmarkTask } from "./pipe-benchmark-worker.js"

type Task = Omit<PipeBenchmarkTask, "gate">
const RUN_LIMIT_MS = 180_000
const EXIT_LIMIT_MS = 30_000

function startWorker() {
  const url = bunWorkers
    ? new URL("./pipe-benchmark-worker.ts", import.meta.url).href
    : "/pipe-worker.js"
  return new Worker(url, { type: "module" })
}

/** Observe exit from construction, including failure before the ready message. */
class Participant {
  readonly exit = new WorkerExitObserver()
  private readonly closed = Promise.withResolvers<boolean>()
  private stopping = false

  constructor(
    readonly worker: Worker,
    fail: (error: Error) => void,
  ) {
    this.exit.watchClose(worker)
    this.exit.whenExited((proven) => {
      this.closed.resolve(proven)
      if (!this.stopping) fail(new Error("pipe Worker exited early"))
    })
    worker.onerror = (event) => {
      event.preventDefault()
      fail(new Error(event.message))
    }
    worker.onmessageerror = () => fail(new Error("invalid pipe Worker message"))
  }

  private next<T>() {
    return new Promise<T>((resolve) => {
      this.worker.onmessage = ({ data }: MessageEvent<T>) => resolve(data)
    })
  }

  /** Browser Workers identify themselves on the lifetime locks before receiving any pipe. */
  private async identify() {
    const locks = lifetimeLocks()
    if (!locks) throw new Error("pipe benchmark requires Web Locks")
    const arm = this.exit.armLifetime(locks)
    const reply = this.next<WorkerLifetimeReply>()
    this.worker.postMessage({ type: WorkerLifetimeType.HOLD, arm })
    const report = await reply
    if (report?.type !== WorkerLifetimeType.REPORT || report.name !== arm.exit || !report.client)
      throw new Error("pipe Worker lifetime missing")
    this.exit.identify(report)
  }

  async prepare(task: Task, gate: Int32Array) {
    if (!bunWorkers) await this.identify()
    const ready = this.next()
    this.worker.postMessage({ ...task, gate })
    if ((await ready) !== PipeBenchmarkSignal.READY) throw new Error("pipe Worker not ready")
  }

  async finish() {
    if ((await this.next()) !== PipeBenchmarkSignal.DONE) throw new Error("pipe Worker failed")
  }

  async stop() {
    this.stopping = true
    this.worker.onmessage = null
    this.worker.onerror = null
    this.worker.onmessageerror = null
    this.exit.expectIdleExit(this.worker.terminate())
    if (!(await this.closed.promise)) throw new Error("pipe Worker exit unproven")
  }
}

async function stopAll(workers: readonly Participant[], limit: number) {
  try {
    const results = await withinProgressLimit("pipe Worker exit", limit, () =>
      Promise.allSettled(workers.map((entry) => entry.stop())),
    )
    const errors = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    )
    if (errors.length) throw new AggregateError(errors, "pipe Worker cleanup failed")
  } finally {
    for (const entry of workers) entry.exit.cancel()
  }
}

/** Both clocks include gate wakeup, scheduling and the final message to the supervisor. */
async function measure(workers: readonly Participant[], tasks: readonly Task[]) {
  const gate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  await Promise.all(workers.map((entry, i) => entry.prepare(tasks[i]!, gate)))
  const finished = Promise.all(workers.map((entry) => entry.finish()))
  const cpu = bunWorkers ? process.cpuUsage() : undefined
  const from = performance.now()
  Atomics.store(gate, PipeBenchmarkGate.WORD, PipeBenchmarkGate.OPEN)
  Atomics.notify(gate, PipeBenchmarkGate.WORD)
  await finished
  const ms = performance.now() - from
  const used = cpu && process.cpuUsage(cpu)
  return { ms, cpuMs: used && (used.user + used.system) / 1000 }
}

export async function inWorkers(
  tasks: readonly Task[],
  create = startWorker,
  exitLimitMs = EXIT_LIMIT_MS,
) {
  const workers: Participant[] = []
  const failure = Promise.withResolvers<never>()
  try {
    while (workers.length < tasks.length) workers.push(new Participant(create(), failure.reject))
    return await withinProgressLimit("pipe Workers", RUN_LIMIT_MS, () =>
      Promise.race([measure(workers, tasks), failure.promise]),
    )
  } finally {
    await stopAll(workers, exitLimitMs)
  }
}
