/** Everything behind `filesystem.root()`. The page loads it with the first folder that it opens. */
import { LocksInRust, NONE } from "../../../core.ts"
import { Folder } from "../../own/rooted/folder.ts"
import { FileLocks } from "../../own/rooted/locks.ts"
import { Replacing } from "../../own/rooted/replacing.ts"
import { Session } from "../../own/rooted/session.ts"
import type { Stage } from "../../own/rooted/stage.ts"
import type { RuntimeFilesystem } from "../../types/files.ts"
import type { FileStage, RootedFilesystem } from "../../types/rooted.ts"
import { notBuilt } from "../not-built.ts"
import type { Started } from "../page.ts"
import { rootedFilesystem, type Shared } from "./folder.ts"
import { linksOf, pathOf } from "./input.ts"
import { reconciled, volumeOf } from "./publishing.ts"

export interface Rooted {
  readonly root: RuntimeFilesystem["root"]
  readonly reconcile: RuntimeFilesystem["reconcile"]
  end(): Promise<void>
}

export function startRooted({ core, files, image, kernel, notices }: Started): Rooted {
  const session = new Session(files)
  const locks = new FileLocks(kernel, files, notices, core && new LocksInRust(core))
  const imageBytes = (source: Int32Array): Uint8Array => {
    const index = image.find(source)
    return index === NONE ? notBuilt("an open file that comes later")() : image.bytesOf(index)
  }
  const { steps, saving } = session
  const replacing = new Replacing(session)
  const folders = new WeakMap<RootedFilesystem, Folder>()
  const stages = new WeakMap<FileStage, Stage>()
  const parts = { session, locks, steps, saving, imageBytes, replacing }
  const shared: Shared = { ...parts, folders, stages }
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
