import { installOpfsIoWorker } from "../diskfs/opfs-io-worker.js"
import { installVfsKernelWorker, type KernelWorkerHostOptions } from "./kernel-worker.js"

/** The page selects the OPFS entry with a fragment on a custom kernel URL. */
export function installFilesystemWorker(options?: KernelWorkerHostOptions): void {
  const scope = self as unknown as {
    location?: { readonly hash?: string }
    onmessage: ((event: MessageEvent) => void) | null
    postMessage(message: unknown, transfer?: Transferable[]): void
  }
  if (scope.location?.hash === "#opfs-io") installOpfsIoWorker(scope)
  else installVfsKernelWorker(scope, options)
}
