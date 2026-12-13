import { FaultingMemoryDisk } from "../vfs/diskfs/disk.js"
import { StorageBackend } from "../vfs/types.js"
import type { KernelWorkerHostOptions } from "../vfs/worker/kernel-worker.js"

/** Exercise the real mount and diskfs paths without a browser catalog, lock manager or I/O Worker. */
export function memoryDisks(
  disk?: FaultingMemoryDisk,
  onOpen?: (workspace: string) => void,
): KernelWorkerHostOptions {
  return {
    lockDisk: async () => ({
      target: { backend: StorageBackend.INDEXEDDB, create: true },
      releaseLock: undefined,
    }),
    openDisk: async (workspace) => {
      onOpen?.(workspace)
      return { disk: disk ?? new FaultingMemoryDisk(), close: async () => {} }
    },
  }
}
