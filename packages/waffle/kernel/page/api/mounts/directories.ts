/** The one list of directories that a runtime has open for its callers. */
import type { Directories } from "../../own/directories.ts"
import type { Ending } from "../../own/ending.ts"
import type { Started } from "../page.ts"

export function sharedDirectories(
  started: Promise<Started>,
  ending: Ending,
): () => Promise<Directories> {
  let directories: Promise<Directories> | undefined
  const load = async (): Promise<Directories> => {
    const [{ files }, own] = await Promise.all([started, import("../../own/directories.ts")])
    return new own.Directories(files)
  }
  // After the hooks of whoever uses the runtime, which may hold some, and before the files are saved.
  ending.onDispose(async () => {
    const all = await directories?.catch(() => undefined)
    await all?.end()
  })
  return async () => {
    ending.mustHaveFiles()
    return (directories ??= load())
  }
}
