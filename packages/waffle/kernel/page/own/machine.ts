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
  const system = await System.boot({ volume, onNeedsReload: onError, supplier })
  const { kernel, files } = system
  // Worker 1 compiles it and tells the others. A failure isn't kept, so the next start asks again.
  const prepared = new Map<number, Promise<unknown>>()
  const prepare = (module: number): Promise<unknown> => {
    const known = prepared.get(module)
    if (known) return known
    const work = system.call("preload", [[system.image.entries[module]!.name]])
    prepared.set(module, work)
    work.catch(() => prepared.delete(module))
    return work
  }
  return {
    kernel,
    files,
    image: new SystemImage(system.image),
    watches: () => addedTo(kernel).watches,
    prepare,
    bring: (...file) => system.pending.bringContents(...file),
    stop: () => system.stop(),
  }
}
