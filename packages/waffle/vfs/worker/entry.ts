import { installOpfsIoWorker } from "../diskfs/opfs-io-worker.js"
import { installVfsKernelWorker, type KernelWorkerHostOptions } from "./kernel-worker.js"

/** A kernel starts its nested OPFS worker from its own URL with a different fragment. */
export function installFilesystemWorker(options?: KernelWorkerHostOptions): void {
  const scope = self as unknown as {
    location?: { readonly hash?: string }
    onmessage: ((event: MessageEvent) => void) | null
    postMessage(message: unknown, transfer?: Transferable[]): void
  }
  if (scope.location?.hash === "#opfs-io") installOpfsIoWorker(scope)
  else installVfsKernelWorker(scope, options)
}
