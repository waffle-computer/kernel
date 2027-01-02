import {
  MessageKind,
  WORKER_ARGUMENT,
  type FailureSummary,
  type Job,
  type RunSummary,
  type Usage,
  type WorkerMessage,
} from "./shard.ts"

/**
 * How long one run may keep the engine busy. A runaway loop of guest code cannot be interrupted from
 * inside, so the process ends, and the campaign reports an incomplete run and no verdict.
 */
const STALL_MS = 60_000
const START = "its start"
/**
 * Bun has only few places of 4 GiB, in which a Wasm memory needs no look at each address. Once they are taken, each new memory costs
 * a whole garbage collection, and a run can make hundreds of them.
 */
export const MANY_MEMORIES = { BUN_JSC_useWasmFastMemory: "0" } as const

export interface WorkerResult {
  readonly runs: readonly RunSummary[]
  readonly failures: readonly FailureSummary[]
  readonly usage: Usage | undefined
  /** Why the worker did not finish its job. */
  readonly problem: string | undefined
}

const running = new Set<Bun.Subprocess>()
process.on("exit", () => {
  for (const child of running) child.kill("SIGKILL")
})
/** For a command: whoever stops it also stops the processes that it has started. Without this, a signal ends only the command. */
export function endOnSignals(): void {
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => process.exit(1))
}

/** Run `job` in a fresh process of the program at `main`, and end it if it stops reporting. */
export async function runInWorker(
  main: string,
  job: Job,
  stallMs = STALL_MS,
): Promise<WorkerResult> {
  const runs: RunSummary[] = []
  const failures: FailureSummary[] = []
  let usage: Usage | undefined
  let problem: string | undefined
  /** Nothing yet in a replay, which has only one run. */
  let doing: string | undefined
  const receive = (message: WorkerMessage): void => {
    stall.refresh()
    if (message.kind === MessageKind.BEGIN) doing = message.what
    if (message.kind === MessageKind.RUN) runs.push(message.run)
    if (message.kind === MessageKind.FAILURE) failures.push(message.failure)
    if (message.kind === MessageKind.DONE) usage = message.usage
    if (message.kind === MessageKind.ERROR)
      problem = doing === undefined ? message.detail : `during ${doing}: ${message.detail}`
  }
  const child = Bun.spawn([process.execPath, main, WORKER_ARGUMENT, job.kind], {
    env: { ...process.env, ...MANY_MEMORIES },
    // A list of many seeds is longer than Linux lets an argument be.
    stdio: [new Blob([JSON.stringify(job)]), "inherit", "inherit"],
    ipc: (message) => receive(message as WorkerMessage),
  })
  running.add(child)
  const stall = setTimeout(() => {
    problem = `nothing was heard for ${stallMs} ms during ${doing ?? START}, so the process was stopped`
    child.kill("SIGKILL")
  }, stallMs)
  try {
    await child.exited
  } finally {
    clearTimeout(stall)
    child.kill("SIGKILL")
    running.delete(child)
  }
  const exit = child.signalCode ?? child.exitCode
  if (!usage) problem ??= `the process ended early with ${exit} during ${doing ?? START}`
  // It reported everything, but something was wrong with it that no run can be blamed for.
  if (exit !== 0) problem ??= `the process ended with ${exit} after its last report`
  return { runs, failures, usage, problem }
}
