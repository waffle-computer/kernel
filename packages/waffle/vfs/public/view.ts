import { Errno, VfsErrnoError } from "../errno.js"
import { RuntimeViewClient } from "../ownership/runtime-view.js"
import type { RootedFilesystem, RuntimeView } from "./types.js"

/**
 * Connect a `MessagePort` issued by `runtime.createViewPort()` into a `RuntimeView`. Rejects with
 * `EACCES` if the runtime refused the grants.
 */
export async function connectRuntimeView(port: MessagePort): Promise<RuntimeView> {
  const { connectPortView } = await import("../ownership/view-client.js")
  return connectPortView(port, (fsPort) => {
    const client = new RuntimeViewClient(fsPort)
    return { root: createRemoteViewRootedFilesystem(client), close: () => client.close() }
  })
}

function createRemoteViewRootedFilesystem(client: RuntimeViewClient): RootedFilesystem {
  const unsupported = (name: string): Promise<never> =>
    Promise.reject(new VfsErrnoError(Errno.ENOTSUP, `${name} is not exposed on scoped RuntimeView`))

  return {
    volume: "runtime-view",
    stat: (path, opts) => client.stat(path, opts?.follow ?? true),
    statMany: () => unsupported("statMany"),
    open: () => unsupported("open"),
    openRevision: () => unsupported("openRevision"),
    readFile: (path, opts) => client.readFile(path, opts?.maxBytes),
    mkdir: async (path, opts) => {
      await client.mkdir(path, opts?.mode)
    },
    link: () => unsupported("link"),
    linkFrom: () => unsupported("linkFrom"),
    symlink: () => unsupported("symlink"),
    readlink: () => unsupported("readlink"),
    chmod: () => unsupported("chmod"),
    setTimes: () => unsupported("setTimes"),
    createPending: () => unsupported("createPending"),
    fillPending: () => unsupported("fillPending"),
    stageFile: () => unsupported("stageFile"),
    stageTree: () => unsupported("stageTree"),
    replaceFile: () => unsupported("replaceFile"),
    replaceContent: () => unsupported("replaceContent"),
    replaceSymlink: () => unsupported("replaceSymlink"),
    publishTree: () => unsupported("publishTree"),
    unpublishTree: () => unsupported("unpublishTree"),
    rename: () => unsupported("rename"),
    unlink: (path, options) => client.unlink(path, options),
    rmdir: () => unsupported("rmdir"),
    async *readdir(path, opts) {
      const entries = await client.readdir(path, opts?.pageEntries)
      if (entries.length > 0) yield entries
    },
    watch() {
      return {
        [Symbol.asyncIterator]() {
          return {
            next: () => unsupported("watch"),
          }
        },
      }
    },
    reconcile: () => unsupported("reconcile"),
    sync: () => unsupported("sync"),
    close: async () => {
      client.close()
    },
  }
}
