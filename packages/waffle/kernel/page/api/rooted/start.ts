/** Everything behind `filesystem.root()`. The page loads it with the first folder that it opens. */
import { NONE } from "../../../core.ts"
import { Folder } from "../../own/rooted/folder.ts"
import { Replacing } from "../../own/rooted/replacing.ts"
import { Session } from "../../own/rooted/session.ts"
import type { RuntimeFilesystem } from "../../types/files.ts"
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

export function startRooted({ files, image }: Started): Rooted {
  const session = new Session(files)
  const imageBytes = (source: Int32Array): Uint8Array => {
    const index = image.find(source)
    return index === NONE ? notBuilt("an open file that comes later")() : image.bytesOf(index)
  }
  const { steps, saving } = session
  const replacing = new Replacing(session)
  const maps = { folders: new WeakMap(), stages: new WeakMap() }
  const shared: Shared = { session, steps, saving, imageBytes, replacing, ...maps }
  return {
    root: (path, options = {}) =>
      session.call(async () => {
        const keepsName = (options.binding ?? "entry") === "entry"
        const how = { links: linksOf(options), keepsName }
        return rootedFilesystem(shared, await Folder.open(steps, pathOf(path), how))
      }),
    reconcile: (volume, operation) =>
      session.call(() => reconciled(shared, volumeOf(volume), operation)),
    end: () => session.end(),
  }
}
