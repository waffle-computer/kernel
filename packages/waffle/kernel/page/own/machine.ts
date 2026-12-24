/** Starts the system with its Workers for a runtime. Only the page's first need of it loads this file. */
import { addedTo } from "../../core-install.ts"
import { SystemImage } from "../../late/system-image.ts"
import { System } from "../system.ts"
import type { StartMachine } from "../api/page.ts"

const SAVED = "opfs"
const NAME = "waffle"

export const startMachine: StartMachine = async ({ filesystem = {} }, onError, supplier) => {
  const { storage, name = NAME } = filesystem
  const volume = storage === SAVED ? name : undefined
  const system = await System.boot({ volume, onError, onNeedsReload: onError, supplier })
  const { kernel, files } = system
  return {
    kernel,
    files,
    image: new SystemImage(system.image),
    filesInRust: system.filesInRust,
    watches: () => addedTo(kernel).watches,
    bring: (...file) => system.pending.bringContents(...file),
    stop: () => system.stop(),
  }
}
