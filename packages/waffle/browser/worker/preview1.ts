import type { RuntimeWorkerRequest, WorkerExecutor } from "../worker.js"

export const preview1Executor: WorkerExecutor = { run: (_context, exited) => exited ?? 0 }

export function resolvePreview1Executor(_request: RuntimeWorkerRequest): Promise<WorkerExecutor> {
  return Promise.resolve(preview1Executor)
}

/** The executor of a bootstrap. One that fails to load fails the setup, which reports it. */
export async function preview1BootstrapExecutor(
  request: RuntimeWorkerRequest,
): Promise<WorkerExecutor> {
  try {
    return await resolvePreview1Executor(request)
  } catch (error) {
    return {
      ...preview1Executor,
      setup() {
        throw error
      },
    }
  }
}

/** Whether a `fork` of this command can go on in a Worker of its own. */
export function canResumeCommand(req: RuntimeWorkerRequest, executor: unknown): boolean {
  return Boolean(
    req.continuation &&
    executor === preview1Executor &&
    req.runtimeProcess &&
    req.processOwner &&
    req.parkLane,
  )
}
