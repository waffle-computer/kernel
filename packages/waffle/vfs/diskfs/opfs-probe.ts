import { Errno, VfsErrnoError } from "../errno.js"
import { isDiskfsOpfsExtentName } from "./opfs-layout.js"
import { NodeKinds } from "../../core/node-kinds.js"
import type { ListedDirectory, OpfsEntry } from "./storage-availability.js"

export function abortError(signal: AbortSignal, fallback = "OPFS operation cancelled"): Error {
  if (signal.reason instanceof Error) return signal.reason
  return new VfsErrnoError(Errno.ECANCELED, fallback)
}

export function raceAbort<T>(
  pending: Promise<T>,
  signal?: AbortSignal,
  fallback = "OPFS operation cancelled",
): Promise<T> {
  if (!signal) return pending
  if (signal.aborted) {
    void pending.catch(() => {})
    return Promise.reject(abortError(signal, fallback))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal, fallback))
    signal.addEventListener("abort", onAbort, { once: true })
    pending.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener("abort", onAbort)
        reject(err)
      },
    )
  })
}

/** Whether an entry is an extent file the diskfs OPFS I/O worker writes (`e<id>`). */
function isExtentFile({ name, kind }: OpfsEntry): boolean {
  return kind === NodeKinds.FILE && isDiskfsOpfsExtentName(name)
}

async function scanForExtentFile(
  entries: AsyncIterator<OpfsEntry>,
  signal?: AbortSignal,
): Promise<boolean> {
  for (;;) {
    const next = await raceAbort(entries.next(), signal)
    if (next.done) return false
    if (isExtentFile(next.value)) return true
    if (signal?.aborted) throw abortError(signal)
  }
}

/**
 * Whether `volume` holds an extent file. The signal is checked before the listing starts and
 * before each further read, so a cancelled probe starts no read, and a read in flight races it.
 */
export async function hasExtentFile(
  volume: ListedDirectory,
  signal?: AbortSignal,
): Promise<boolean> {
  // Chromium starts reading the directory as soon as the iterator is created.
  if (signal?.aborted) throw abortError(signal)
  const entries = volume.values()[Symbol.asyncIterator]()
  try {
    return await scanForExtentFile(entries, signal)
  } catch (err) {
    if (signal?.aborted || !(err instanceof DOMException)) throw err
    throw new VfsErrnoError(Errno.EIO, `Cannot list OPFS volume: ${err.name}`)
  } finally {
    // Not awaited: a listing read left pending by cancellation must not hold up the abort.
    void entries.return?.()?.catch(() => {})
  }
}
