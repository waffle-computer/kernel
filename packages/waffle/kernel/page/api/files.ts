/** The plain file calls of the page, on the whole file tree. See `own/store.ts` for whom they act. */
import { NONE } from "../../core.ts"
import type { Elsewhere } from "../own/files/contents.ts"
import {
  checkLimit,
  checkMode,
  durably,
  removeOrder,
  type WriteOrder,
  writeOrder,
} from "./files/options.ts"
import { FilesState } from "./files/state.ts"
import { directoryOf, metadataOf, resolvedOf, statOf, syncResults } from "./files/views.ts"
import { notBuilt } from "./not-built.ts"
import type { KernelFilesystem, Page, Started } from "./page.ts"

export type FilesApi = Pick<
  KernelFilesystem,
  | "chmod"
  | "listFiles"
  | "lookup"
  | "mkdirp"
  | "move"
  | "onStateChange"
  | "readFile"
  | "readText"
  | "remove"
  | "resolvePath"
  | "stat"
  | "state"
  | "sync"
  | "vfs"
  | "writeFile"
  | "writeFileDurable"
>
const decoder = new TextDecoder()

export function filesOf(page: Page): FilesApi {
  const { ending, started, options } = page
  const state = new FilesState(page)
  // Registered before any other hook, so it is the last: hooks may use files, and none is open when they are saved.
  ending.onDispose(async () => {
    const all = await started.catch(() => undefined)
    await all?.store.end()
    state.end()
  })
  const storage = options.filesystem?.storage ?? "memory"
  const vfs = Object.freeze({
    implementation: `waffle-vfs-${storage}`,
    persistent: storage === "opfs",
    storage,
  })

  const running = async (): Promise<Started> => {
    ending.mustHaveFiles()
    return started
  }
  const readFile: FilesApi["readFile"] = async (path, asked = {}) => {
    checkLimit(asked)
    const { signal, maxBytes } = asked
    signal?.throwIfAborted()
    const all = await running()
    signal?.throwIfAborted()
    const found = await all.store.contents.read(path, maxBytes)
    signal?.throwIfAborted()
    return found && "source" in found ? fromImage(all, found) : found
  }
  const write = async (path: string, order: WriteOrder): Promise<void> => {
    const { contents, saving } = (await running()).store
    const { bytes, ifContent, isDurable: toDisk } = order
    if (ifContent) await contents.writeIf(path, ifContent, bytes, toDisk)
    else await contents.write(path, bytes, { ...order, toDisk })
    if (toDisk) await saving.sync()
  }
  return {
    readFile,
    readText: async (path, asked) => {
      const bytes = await readFile(path, asked)
      return bytes && decoder.decode(bytes)
    },
    writeFile: async (path, content, asked = {}) => write(path, writeOrder(content, asked)),
    writeFileDurable: (path, content, asked = {}) =>
      durably(path, async () => write(path, { ...writeOrder(content, asked), isDurable: true })),
    remove: async (path, condition) => {
      const expected = removeOrder(condition)
      const { contents, tree } = (await running()).store
      return expected ? contents.removeIf(path, expected) : tree.remove(path)
    },
    mkdirp: async (path) => (await running()).store.tree.makeDirs(path),
    move: async (from, to) => (await running()).store.tree.move(from, to),
    chmod: async (path, mode) => {
      checkMode(mode)
      await (await running()).store.tree.chmod(path, mode)
    },
    listFiles: async (path = "/") => (await running()).store.tree.paths(path),
    stat: async (path, { follow = true } = {}) => {
      const found = await (await running()).store.tree.find(path, follow)
      return found && statOf(found)
    },
    lookup: async (path) => {
      const { tree } = (await running()).store
      const found = await tree.find(path, false)
      if (!found) return undefined
      const metadata = metadataOf(found)
      if (metadata.kind !== "dir") return metadata
      const children = await tree.children(path)
      return children && directoryOf(found, children)
    },
    resolvePath: async (path) => {
      const found = await (await running()).store.tree.resolve(path)
      return found && resolvedOf(found)
    },
    sync: async () => {
      const { saving } = (await running()).store
      return syncResults(await saving.all())
    },
    get onStateChange() {
      return state.observer
    },
    set onStateChange(observer) {
      state.observer = observer
    },
    get state() {
      return state.current
    },
    vfs,
  }
}
/** The files of the system image are not in the store until somebody writes to them. */
function fromImage({ image }: Started, { source }: Elsewhere): Uint8Array<ArrayBuffer> {
  const index = image.find(source)
  if (index === NONE) return notBuilt("filesystem.readFile of a file that comes later")()
  return new Uint8Array(image.bytesOf(index))
}
