/** The files and the mounts of a runtime with everything in memory, and what its errors say. */
import { type Made, makeRuntime } from "../../kernel/page/api/fake-worker.ts"
import type { Runtime, RuntimeOptions } from "../../../runtime.ts"

export type Page = Pick<Runtime, "filesystem" | "mounts">

const made: Made[] = []
export function start(options: RuntimeOptions = {}): Page {
  const all = makeRuntime({}, options)
  made.push(all)
  // What the new page has not built yet is missing in its type too, and throws when a test asks for it.
  return all.runtime as unknown as Page
}
export async function stopAll(): Promise<void> {
  for (const { runtime } of made.splice(0)) await runtime.dispose().catch(() => {})
}

/** The errors of the page carry the numbers of WASI. */
const ERRORS: Readonly<Record<number, string>> = {
  10: "EBUSY",
  28: "EINVAL",
  44: "ENOENT",
  51: "ENOSPC",
  69: "EROFS",
  75: "EXDEV",
}
/** The name of the error that a call fails with, or `ok`. */
export async function codeOf(work: Promise<unknown>): Promise<string> {
  try {
    await work
    return "ok"
  } catch (error) {
    const { errno } = error as { readonly errno?: number }
    return ERRORS[errno ?? -1] ?? String(error)
  }
}
