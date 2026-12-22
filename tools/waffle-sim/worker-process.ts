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

export interface WorkerResult {
  readonly runs: readonly RunSummary[]
  readonly failures: readonly FailureSummary[]
  readonly usage: Usage | undefined
  /** Why the worker did not finish its job. */
  readonly problem: string | undefined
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
  const receive = (message: WorkerMessage): void => {
    stall.refresh()
    if (message.kind === MessageKind.RUN) runs.push(message.run)
    if (message.kind === MessageKind.FAILURE) failures.push(message.failure)
    if (message.kind === MessageKind.DONE) usage = message.usage
    if (message.kind === MessageKind.ERROR) problem = message.detail
  }
  const child = Bun.spawn([process.execPath, main, WORKER_ARGUMENT, JSON.stringify(job)], {
    stdio: ["ignore", "inherit", "inherit"],
    ipc: (message) => receive(message as WorkerMessage),
  })
  const stall = setTimeout(() => {
    problem = `no run ended for ${stallMs} ms after run ${runs.length}, so the process was stopped`
    child.kill("SIGKILL")
  }, stallMs)
  try {
    await child.exited
  } finally {
    clearTimeout(stall)
    child.kill("SIGKILL")
  }
  if (!usage) problem ??= `the process ended early with ${child.signalCode ?? child.exitCode}`
  return { runs, failures, usage, problem }
}
