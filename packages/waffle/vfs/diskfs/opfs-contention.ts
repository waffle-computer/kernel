import { CONTENTION_PROBE_PREFIX } from "./opfs-layout.js"
import {
  domErrorName,
  requireOpfsRoot,
  requireSyncAccessHandleCapable,
} from "./storage-availability.js"

/** What one failed `createSyncAccessHandle()` says about its file. */
export const OpenFailure = Object.freeze({
  /** Another handle holds the file, such as a predecessor still shutting down. */
  CONTENDED: "contended",
  /** Worth retrying, but no proof of another handle. */
  TRANSIENT: "transient",
  /** The file cannot be opened: fail `EIO` naming it and the browser's error. */
  FAILED: "failed",
  /** Not the open's own failure, such as denied storage: rethrown for the caller to classify. */
  FATAL: "fatal",
} as const)
export type OpenFailure = (typeof OpenFailure)[keyof typeof OpenFailure]

/**
 * The error name this engine gives a second sync handle on a held file, or undefined when the
 * second open succeeds.
 */
export type ContentionName = string | undefined

/**
 * Learn how this engine reports contention: hold one sync handle on a fresh scratch file and try
 * a second. It runs in place of an open that just failed, on that open's handle permit. Any
 * failure, including removing the scratch file, rejects. `finished` hears of each call.
 */
export async function probeContentionName(finished?: () => void): Promise<ContentionName> {
  const root = await requireOpfsRoot("OPFS storage is unavailable")
  finished?.()
  const name = `${CONTENTION_PROBE_PREFIX}${crypto.randomUUID()}`
  const file = await root.getFileHandle(name, { create: true })
  finished?.()
  try {
    requireSyncAccessHandleCapable(file)
    const held = await file.createSyncAccessHandle()
    finished?.()
    try {
      return await file.createSyncAccessHandle().then(
        (second) => void second.close(),
        (error: unknown) => domErrorName(error),
      )
    } finally {
      finished?.()
      held.close()
      finished?.()
    }
  } finally {
    await root.removeEntry(name)
    finished?.()
  }
}

/**
 * What a failed `createSyncAccessHandle()` on `file` means. Chromium and Firefox report contention
 * as `NoModificationAllowedError`. WebKit reports it as `InvalidStateError`, which Chromium also
 * raises for unrelated failures (`FILE_ERROR_FAILED`), so `InvalidStateError` counts as contention
 * only on an engine whose probe, read through `contention`, shows that name, and only while the
 * file stays readable. Reading the file takes no sync access lock.
 */
export async function classifyOpenFailure(
  file: { getFile(): Promise<unknown> },
  error: unknown,
  contention: () => Promise<ContentionName>,
): Promise<OpenFailure> {
  const name = domErrorName(error)
  if (name === "NoModificationAllowedError") return OpenFailure.CONTENDED
  if (name === "NotReadableError") return OpenFailure.TRANSIENT
  if (name !== "InvalidStateError") return OpenFailure.FATAL
  if ((await contention()) !== name) return OpenFailure.FAILED
  const readable = await file.getFile().then(
    () => true,
    () => false,
  )
  return readable ? OpenFailure.CONTENDED : OpenFailure.FAILED
}
