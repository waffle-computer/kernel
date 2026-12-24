/** The files and the mounts of a runtime with everything in memory, and what its errors say. */
import { type Made, makeRuntime } from "../../kernel/page/api/fake-worker.ts"
import { ROOT_INO } from "../../../kernel/core.ts"
import type { Runtime, RuntimeOptions } from "../../../runtime.ts"

export type Page = Pick<Runtime, "filesystem" | "mounts">

const made: Made[] = []
export function start(options: RuntimeOptions = {}): Page {
  return pageOf(makeRuntime({}, options))
}
/** The same with links that are there from the start: their paths, and what each says. */
export function startWithLinks(links: Readonly<Record<string, string>>): Page {
  const all = makeRuntime({})
  for (const [path, target] of Object.entries(links)) {
    const errno = all.files.symlink(target, ROOT_INO, path)
    if (errno < 0) throw new Error(`${path}: ${errno}`)
  }
  return pageOf(all)
}
function pageOf(all: Made): Page {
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
  20: "EEXIST",
  28: "EINVAL",
  44: "ENOENT",
  51: "ENOSPC",
  54: "ENOTDIR",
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
