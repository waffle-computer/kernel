import { installVfsKernelWorker } from "../../vfs/worker/kernel-worker.js"

const ignore = (): void => {}

type KernelScope = Parameters<typeof installVfsKernelWorker>[0]

/** A kernel Worker in this realm that takes its lifetime locks when the page asks, as a real one. */
export function kernelWorker(host?: Parameters<typeof installVfsKernelWorker>[1]): Worker {
  const listeners = { onmessage: undefined as ((event: MessageEvent) => void) | undefined }
  const event = (data: unknown) => new MessageEvent("message", { data })
  const scope: KernelScope = {
    onmessage: null,
    postMessage: (message) => queueMicrotask(() => listeners.onmessage?.(event(message))),
  }
  const kernel = installVfsKernelWorker(scope, host)
  const worker = Object.assign(listeners, {
    postMessage: (message: unknown) => scope.onmessage?.(event(message)),
    terminate: () => void kernel.dispose().catch(ignore),
    addEventListener: ignore,
    removeEventListener: ignore,
  })
  return worker as unknown as Worker
}
