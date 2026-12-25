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
import { contentPending, isPending } from "../own/late/elsewhere.ts"
import type { Supplies } from "../own/supplies.ts"
import { unlessAborted } from "../own/aborts.ts"
import { FilesState } from "./files/state.ts"
import { entryOf, resolvedOf, statOf, syncResults } from "./files/views.ts"
import type { RuntimeFilesystem } from "../types/files.ts"
import type { Page, Started } from "./page.ts"

export type FilesApi = Pick<
  RuntimeFilesystem,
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
    for (;;) {
      const all = await running()
      signal?.throwIfAborted()
      const found = await all.store.contents.read(path, maxBytes)
      signal?.throwIfAborted()
      if (!found || !("source" in found)) return found
      const bytes = await fromElsewhere(all, page.supplies, found, signal)
      // None means that the file has its contents or awaits others by now, as that of a program does once it is loaded.
      if (bytes.length > 0) return bytes
    }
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
      const { image, store } = await running()
      const found = await store.tree.find(path, follow)
      return found && statOf(found, isPending({ image, supplies: page.supplies }, found.stat))
    },
    lookup: async (path) => {
      const found = await (await running()).store.tree.lookup(path)
      return found && entryOf(found)
    },
    resolvePath: async (path) => {
      const found = await (await running()).store.tree.resolve(path)
      return found && resolvedOf(found)
    },
    sync: async () => {
      const { store, tellWatchers } = await running()
      try {
        return syncResults(await store.saving.all())
      } finally {
        await tellWatchers()
      }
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
const NEVER = new AbortController().signal
/** The files of the system image are not in the store until somebody writes to them, and those of a package until somebody opens them. */
async function fromElsewhere(
  { files, image }: Started,
  supplies: Supplies,
  { source }: Elsewhere,
  signal: AbortSignal = NEVER,
): Promise<Uint8Array<ArrayBuffer>> {
  const index = image.find(source)
  if (index !== NONE) return new Uint8Array(image.bytesOf(index))
  const bring = supplies.bringOf(source)
  if (!bring) throw contentPending(files.isDurable)
  return new Uint8Array(await unlessAborted(bring(source, signal), signal))
}
