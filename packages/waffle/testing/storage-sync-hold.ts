import {
  classifyOpenFailure,
  OpenFailure,
  probeContentionName,
} from "../vfs/diskfs/opfs-contention.js"
import { ensureStorageRoot } from "../vfs/diskfs/opfs-layout.js"
import { afterHandoff, opfsVolumeDirectory } from "./storage-allocation.js"

const HOLD_CAP_MS = 10_000

interface HoldReply {
  readonly ok: boolean
  readonly name?: string
  readonly message?: string
}

/** The first message on `target`, or undefined after `ms`. */
export function firstMessage<T>(
  target: { onmessage: ((event: MessageEvent<T>) => void) | null },
  ms: number,
): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms)
    target.onmessage = (event: MessageEvent<T>) => {
      clearTimeout(timer)
      resolve(event.data)
    }
  })
}

/**
 * Open one sync handle on `file` in a Worker of its own. The result closes the handle, so the file
 * is free once it settles, and stops the Worker.
 */
async function holdInWorker(volume: string, file: string): Promise<() => Promise<void>> {
  const storage = await ensureStorageRoot("OPFS test storage")
  const source = `
    (async () => {
      try {
        const root = await navigator.storage.getDirectory();
        const disks = await root.getDirectoryHandle(${JSON.stringify(storage.disks)});
        const dir = await disks.getDirectoryHandle(${JSON.stringify(volume)});
        const file = await dir.getFileHandle(${JSON.stringify(file)});
        const held = await file.createSyncAccessHandle();
        self.onmessage = () => {
          held.close();
          self.postMessage({ ok: true });
        };
        self.postMessage({ ok: true });
      } catch (error) {
        self.postMessage({ ok: false, name: error?.name, message: String(error) });
      }
    })();
  `
  const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }))
  const worker = new Worker(url, { type: "module" })
  const stop = () => {
    worker.terminate()
    URL.revokeObjectURL(url)
  }
  let released: Promise<void> | undefined
  const release = async () => {
    const closed = firstMessage<HoldReply>(worker, HOLD_CAP_MS)
    worker.postMessage(null)
    const reply = await closed
    stop()
    if (!reply) throw new Error(`Closing ${volume}/${file} timed out`)
  }
  try {
    const reply = await firstMessage<HoldReply>(worker, HOLD_CAP_MS)
    if (!reply) throw new Error(`Holding ${volume}/${file} timed out`)
    if (!reply.ok) throw new DOMException(reply.message ?? "", reply.name)
    return () => (released ??= release())
  } catch (error) {
    stop()
    throw error
  }
}

/**
 * Hold an existing file of a volume with a sync handle no runtime owns, until the returned release
 * runs. A disposed runtime's handle on it is waited out, told from other failures as the I/O
 * Worker tells them: WebKit reports a held file as `InvalidStateError`.
 */
export function holdOpfsFile(volume: string, file: string): Promise<() => Promise<void>> {
  return afterHandoff(
    async () => {
      const dir = await opfsVolumeDirectory(volume)
      if (!dir) throw new Error(`No OPFS volume for ${volume}`)
      return dir.getFileHandle(file)
    },
    () => holdInWorker(volume, file),
    async (error, held) =>
      (await classifyOpenFailure(held, error, probeContentionName)) === OpenFailure.CONTENDED,
  )
}
