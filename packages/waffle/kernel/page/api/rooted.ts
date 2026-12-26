/** `filesystem.root()`: open files, links, locks, and files that are replaced in one step. */
import { memoizeLoad } from "../../../core/control/memoize-load.ts"
import { loadScript } from "../runtime-files.ts"
import type { RuntimeFilesystem } from "../types/files.ts"
import type { Life, Page } from "./page.ts"
import type { Rooted } from "./rooted/start.ts"

export type RootedApi = Pick<RuntimeFilesystem, "root" | "reconcile">

type Code = Pick<typeof import("./rooted/start.ts"), "startRooted">
/** What this needs of its page. */
interface Surroundings extends Pick<Page, "ending" | "supplies" | "afterFileCalls"> {
  readonly life: Pick<Life, "ownership">
}
export function rootedOf(
  { ending, life, supplies, afterFileCalls }: Surroundings,
  download = (): Promise<Code> => import("./rooted/start.ts"),
): RootedApi {
  let rooted: Promise<Rooted> | undefined
  // A download that failed is asked for again.
  const load = memoizeLoad(async () => {
    const [all, { startRooted }] = await Promise.all([
      afterFileCalls(),
      loadScript(download, import.meta.url),
    ])
    return startRooted(all, supplies, life.ownership.lost)
  })
  // After the hooks of whoever uses the runtime, which may have a folder open, and before the files are saved.
  ending.onDispose(async () => {
    const all = await rooted?.catch(() => undefined)
    await all?.end()
  })
  const running = async (): Promise<Rooted> => {
    ending.mustHaveFiles()
    rooted = load()
    const [all] = await Promise.all([rooted, afterFileCalls()])
    return all
  }
  return {
    root: async (path, options) => (await running()).root(path, options),
    reconcile: async (volume, operation) => (await running()).reconcile(volume, operation),
  }
}
