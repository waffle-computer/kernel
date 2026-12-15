export interface WorkerBootstrapScope {
  onmessage: ((event: MessageEvent) => void) | null
}

function reportBootstrapError(error: unknown): void {
  queueMicrotask(() => {
    throw error
  })
}

function flushBufferedMessages(
  scope: WorkerBootstrapScope,
  pending: MessageEvent[],
  onError: (error: unknown) => void,
): void {
  const queued = pending.splice(0)
  for (const event of queued) {
    const receive = scope.onmessage
    if (!receive) return
    try {
      receive(event)
    } catch (error) {
      onError(error)
    }
  }
}

async function runBootstrap(
  scope: WorkerBootstrapScope,
  install: () => Promise<void>,
  buffer: (event: MessageEvent) => void,
  pending: MessageEvent[],
  onError: (error: unknown) => void,
): Promise<void> {
  try {
    await install()
    if (scope.onmessage === buffer) {
      throw new Error("Worker bootstrap did not install an onmessage handler")
    }
  } catch (error) {
    pending.length = 0
    if (scope.onmessage === buffer) scope.onmessage = null
    onError(error)
    return
  }
  flushBufferedMessages(scope, pending, onError)
}

/**
 * Installs a Worker entry behind a dynamic `import()` so code-split builds never hoist shared
 * runtime symbols into the Worker entry chunk. WebKit re-evaluates a module Worker entry when a
 * dynamically imported chunk statically imports the Worker's own URL.
 *
 * Incoming `MessageEvent`s are buffered in FIFO order until `install` replaces `scope.onmessage`,
 * then flushed in FIFO order to the installed handler. Any bootstrap or flush error is surfaced
 * through `queueMicrotask` so the host's `worker.onerror` receives it.
 */
export function bootstrapWorkerEntry(
  scope: WorkerBootstrapScope,
  install: () => Promise<void>,
  onError: (error: unknown) => void = reportBootstrapError,
): void {
  const pending: MessageEvent[] = []
  const buffer = (event: MessageEvent): void => {
    pending.push(event)
  }
  scope.onmessage = buffer
  void runBootstrap(scope, install, buffer, pending, onError)
}
