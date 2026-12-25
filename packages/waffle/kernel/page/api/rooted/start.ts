/** Everything behind `filesystem.root()`. The page loads it with the first folder that it opens. */
import { FileType, LocksInRust, NONE, type StoreStat } from "../../../core.ts"
import { bringLate, contentPending, isPending } from "../../own/late/elsewhere.ts"
import { Folder } from "../../own/rooted/folder.ts"
import { FileLocks } from "../../own/rooted/locks.ts"
import { Replacing } from "../../own/rooted/replacing.ts"
import { Session } from "../../own/rooted/session.ts"
import type { Supplies } from "../../own/supplies.ts"
import type { Stage } from "../../own/rooted/stage.ts"
import type { RuntimeFilesystem } from "../../types/files.ts"
import type { FileStage, RootedFilesystem } from "../../types/rooted.ts"
import type { Started } from "../page.ts"
import { rootedFilesystem, type Shared } from "./folder.ts"
import { linksOf, pathOf } from "./input.ts"
import { reconciled, volumeOf } from "./publishing.ts"

export interface Rooted {
  readonly root: RuntimeFilesystem["root"]
  readonly reconcile: RuntimeFilesystem["reconcile"]
  end(): Promise<void>
}

const NEVER = new AbortController().signal

export function startRooted(
  { bring, core, files, image, kernel, notices, tellWatchers }: Started,
  supplies: Supplies,
): Rooted {
  const session = new Session(files)
  const locks = new FileLocks(kernel, files, notices, core && new LocksInRust(core))
  const imageBytes = (source: Int32Array): Uint8Array => {
    const index = image.find(source)
    if (index === NONE) throw contentPending(files.isDurable)
    return image.bytesOf(index)
  }
  const bringContents = async (stat: StoreStat, name: string): Promise<boolean> => {
    const { aux, source, type } = stat
    if (type !== FileType.FILE || aux === 0 || image.find(source) !== NONE) return false
    await bringLate({ bring, files, supplies }, stat, name, NEVER)
    return true
  }
  const { steps, saving } = session
  const replacing = new Replacing(session)
  const folders = new WeakMap<RootedFilesystem, Folder>()
  const stages = new WeakMap<FileStage, Stage>()
  const parts = { session, locks, steps, saving, imageBytes, bringContents, replacing }
  const isLate = (stat: StoreStat): boolean => isPending({ image, supplies }, stat)
  const shared: Shared = { ...parts, bring, folders, isPending: isLate, stages, tellWatchers }
  return {
    root: (path, options = {}) =>
      session.call(async () => {
        const keepsName = (options.binding ?? "entry") === "entry"
        const how = { links: linksOf(options), keepsName }
        return rootedFilesystem(shared, await Folder.open(steps, pathOf(path), how))
      }),
    reconcile: (volume, operation) =>
      session.call(() => reconciled(shared, volumeOf(volume), operation)),
    end: async () => {
      locks.interrupt()
      await session.end()
      await locks.stop()
    },
  }
}

// Its files are there already when this one is loaded, see `machine.ts`.
export { startMachine } from "../../own/machine.ts"
