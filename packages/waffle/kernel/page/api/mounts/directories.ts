/** The one list of directories that a runtime has open for its callers. */
import { memoizeLoad } from "../../../../core/control/memoize-load.ts"
import { loadScript } from "../../runtime-files.ts"
import type { Directories } from "../../own/directories.ts"
import type { Ending } from "../../own/ending.ts"
import type { Started } from "../page.ts"

type Code = typeof import("../../own/directories.ts")

export function sharedDirectories(
  afterFileCalls: () => Promise<Pick<Started, "files">>,
  ending: Ending,
  download = (): Promise<Code> => import("../../own/directories.ts"),
): () => Promise<Directories> {
  let directories: Promise<Directories> | undefined
  // A download that failed is asked for again.
  const load = memoizeLoad(async () => {
    const [{ files }, own] = await Promise.all([
      afterFileCalls(),
      loadScript(download, import.meta.url),
    ])
    return new own.Directories(files)
  })
  // After the hooks of whoever uses the runtime, which may hold some, and before the files are saved.
  ending.onDispose(async () => {
    const all = await directories?.catch(() => undefined)
    await all?.end()
  })
  return async () => {
    ending.mustHaveFiles()
    directories = load()
    const [all] = await Promise.all([directories, afterFileCalls()])
    return all
  }
}
