/**
 * The plain file calls of the page, on the whole file tree. See `own/store.ts` for whom they act. This checks and copies what the
 * caller gives, which may change it right after the call, and `files/calls.ts` does the work.
 */
import { memoizeLoad } from "../../../core/control/memoize-load.ts"
import { unlessAborted } from "../own/aborts.ts"
import { canceled } from "../own/last-calls.ts"
import {
  checkLimit,
  checkMode,
  durably,
  removeOrder,
  type WriteOrder,
  writeOrder,
} from "./files/options.ts"
import { FilesState } from "./files/state.ts"
import type { FileCalls } from "./files/calls.ts"
import type { RuntimeFilesystem } from "../types/files.ts"
import type { Page } from "./page.ts"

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
  const { ending, started, options, later } = page
  const state = new FilesState(page)
  /** Aborted when no call gets files any more. */
  const over = new AbortController()
  // All calls wait for the same promise, so none overtakes one before it.
  const calls = memoizeLoad(() => unlessAborted(later.files(), over.signal))
  // Registered before any other hook, so it is the last: hooks may use files, and none is open when they are saved.
  ending.onDispose(async () => {
    const all = await started.catch(() => undefined)
    over.abort(canceled())
    await all?.steps.end()
    state.end()
  })
  const storage = options.filesystem?.storage ?? "memory"
  const vfs = Object.freeze({
    implementation: `waffle-vfs-${storage}`,
    persistent: storage === "opfs",
    storage,
  })

  const running = async (): Promise<FileCalls> => {
    ending.mustHaveFiles()
    return calls()
  }
  const readFile: FilesApi["readFile"] = async (path, asked = {}) => {
    checkLimit(asked)
    const { signal, maxBytes } = asked
    signal?.throwIfAborted()
    return (await running()).read(path, maxBytes, signal)
  }
  const write = async (path: string, order: WriteOrder): Promise<void> =>
    (await running()).write(path, order)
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
      return (await running()).remove(path, expected)
    },
    mkdirp: async (path) => (await running()).store.ways.makeDirs(path),
    move: async (from, to) => (await running()).store.tree.move(from, to),
    chmod: async (path, mode) => {
      checkMode(mode)
      await (await running()).store.tree.chmod(path, mode)
    },
    listFiles: async (path = "/") => (await running()).store.tree.paths(path),
    stat: async (path, { follow = true } = {}) => (await running()).stat(path, follow),
    lookup: async (path) => (await running()).lookup(path),
    resolvePath: async (path) => (await running()).resolve(path),
    sync: async () => (await running()).sync(),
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
