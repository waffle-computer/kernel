import { startTestVfsWorker } from "../vfs-test-fs.js"
import { wasiWorkerCases } from "./process-recycling-wasi-cases.js"

export type WasiWorkerReply = { readonly ok: true } | { readonly ok: false; readonly error: string }

function failure(error: unknown): WasiWorkerReply {
  if (!(error instanceof Error)) return { ok: false, error: String(error) }
  // Only V8 repeats the message in `stack`.
  return { ok: false, error: `${error.message}\n${error.stack ?? ""}` }
}

/** The first error since the case started that no one caught. */
let uncaught: unknown
self.addEventListener("error", (event) => (uncaught ??= event.error ?? event.message))
self.addEventListener("unhandledrejection", (event) => (uncaught ??= event.reason))

function nextTask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve))
}

/**
 * Let the timers and promises that a case left due run now. An error they throw later would fail the
 * next case in this Worker instead. The browser reports a rejected promise only after the timers that
 * were already due, so that takes a second task.
 */
async function runDueTasks(): Promise<void> {
  await nextTask()
  await nextTask()
}

async function runCase(label: string): Promise<WasiWorkerReply> {
  const selected = wasiWorkerCases.find((entry) => entry.label === label)
  if (!selected) return { ok: false, error: `Unknown WASI worker case ${label}` }
  uncaught = undefined
  try {
    selected.run()
    await runDueTasks()
  } catch (error) {
    return failure(error)
  }
  return uncaught === undefined ? { ok: true } : failure(uncaught)
}

self.onmessage = async ({ data }: MessageEvent<{ readonly label: string }>) => {
  // The cases block in Atomics.wait, which would keep a nested test filesystem Worker from starting.
  await startTestVfsWorker()
  self.postMessage(await runCase(data.label))
}
