/** File systems beside the root, and directories that a caller holds open. */
import type { Runtime } from "../../../runtime.ts"
import { OPFS_VFS, VfsError, VfsErrorCode } from "../../../vfs/runtime-error.ts"
import type { RuntimeFilesystem } from "../types/files.ts"
import { mountOrder } from "./mounts/options.ts"
import { notBuiltLater } from "./not-built.ts"
import type { Page, Started } from "./page.ts"

export type MountsApi = Pick<Runtime, "mounts">
export type FoldersApi = Pick<RuntimeFilesystem, "directoryHandle">

const LOST = "The runtime does not have its files any more"

export function mountsOf({ ending, started, life, afterFileCalls }: Page): MountsApi {
  /** What `list` can answer with at once. */
  let now = (): Started | undefined => undefined
  started.then(
    (all) => (now = () => all),
    (error: unknown) => {
      now = () => {
        throw error
      }
    },
  )
  ending.onDispose(async () => {
    const all = await started.catch(() => undefined)
    await all?.mounts.end()
  })
  const running = async (): Promise<Started> => {
    ending.mustHaveFiles()
    return afterFileCalls()
  }
  return {
    mounts: {
      list: () => {
        ending.mustHaveFiles()
        if (life.ownership.isLost) throw new VfsError(VfsErrorCode.OwnerLost, OPFS_VFS, LOST)
        return now()?.mounts.list() ?? []
      },
      mount: async (spec) => {
        const order = mountOrder(spec)
        return (await running()).mounts.mount(order)
      },
      bind: notBuiltLater("mounts.bind"),
      unmount: async (id, { detach = false } = {}) => (await running()).mounts.unmount(id, detach),
    },
  }
}
export function foldersOf({ directories }: Page): FoldersApi {
  return {
    directoryHandle: async (path) => {
      const all = await directories()
      const handle = await all.hold(path)
      // It fails only when the runtime ends, which closes all of them.
      const release = (): void => void all.release(handle).catch(() => {})
      return Object.freeze({ handle, release })
    },
  }
}
