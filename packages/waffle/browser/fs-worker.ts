import { bootstrapWorkerEntry } from "./worker/bootstrap.js"

const OPFS_IO_HASH = "#opfs-io"

const scope = self as unknown as {
  location?: { readonly hash?: string }
  onmessage: ((event: MessageEvent) => void) | null
  postMessage(message: unknown, transfer?: Transferable[]): void
}

bootstrapWorkerEntry(scope, async () => {
  if (scope.location?.hash === OPFS_IO_HASH) {
    const { installOpfsIoWorker } = await import("../vfs/diskfs/opfs-io-worker.js")
    installOpfsIoWorker(scope)
    return
  }
  const { installVfsKernelWorker } = await import("../vfs/worker/kernel-worker.js")
  installVfsKernelWorker(scope)
})
