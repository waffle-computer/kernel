import { existsSync, readdirSync } from "node:fs"
import { join, resolve } from "node:path"
import { runOwned } from "./owned-command.ts"

/** The archive CI packed for every job. Without it, a check packs its own. */
const ARCHIVE_VARIABLE = "RUNTIME_ARCHIVE"
const PACK_TIMEOUT_MS = 300_000

interface ArchiveOptions {
  readonly signal?: AbortSignal | undefined
  /** The caller has just made `dist`, and other work reads it now. Packing would delete it otherwise. */
  readonly isPrepared?: boolean
}
/**
 * The runtime archive an install check should use: the one named by `RUNTIME_ARCHIVE`, or a fresh
 * one in `directory`. Either way its source was rewritten as a release's is.
 */
export async function runtimeArchive(
  directory: string,
  { signal, isPrepared = false }: ArchiveOptions = {},
): Promise<string> {
  const given = process.env[ARCHIVE_VARIABLE]
  if (given) {
    if (!existsSync(given)) throw new Error(`${ARCHIVE_VARIABLE} names no file: ${given}`)
    return resolve(given)
  }
  const pack = ["bun", join(import.meta.dir, "pack-runtime.ts"), "--destination", directory]
  await runOwned(isPrepared ? pack.concat("--prepared") : pack, {
    signal,
    timeoutMs: PACK_TIMEOUT_MS,
  })
  const archives = readdirSync(directory).filter((entry) => entry.endsWith(".tgz"))
  if (archives.length !== 1)
    throw new Error(`expected one runtime archive in ${directory}, found ${archives.length}`)
  return join(directory, archives[0]!)
}
