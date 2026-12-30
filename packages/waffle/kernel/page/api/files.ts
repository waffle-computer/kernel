/**
 * The plain file calls of the page, on the whole file tree. See `own/store.ts` for whom they act. This checks and copies what the
 * caller gives, which may change it right after the call, and `files/calls.ts` does the work.
 */
import {
  checkLimit,
  checkMode,
  durably,
  removeOrder,
  type WriteOrder,
  writeOrder,
} from "./files/options.ts"
import { unlessAborted } from "../../late/aborts.ts"
import { FilesState } from "./files/state.ts"
import type { FileCalls } from "./files/calls.ts"
import type { RuntimeFilesystem } from "../types/files.ts"
import { Storage } from "./life/options.ts"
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
  const { ending, started, later, life } = page
  const state = new FilesState(page)
  const { calls } = later
  // Registered before any other hook, so it is the last: hooks may use files, and none is open when they are saved.
  ending.onDispose(async () => {
    const all = await started.catch(() => undefined)
    await calls.end(life.plan.shutdownTimeoutMs)
    await all?.steps.end()
    state.end()
  })
  const storage = life.plan.volume === undefined ? Storage.Memory : Storage.Saved
  const vfs = Object.freeze({
    implementation: `waffle-vfs-${storage}`,
    persistent: storage === Storage.Saved,
    storage,
  })

  const run = async <T>(work: (calls: FileCalls) => T): Promise<Awaited<T>> => {
    ending.mustHaveFiles()
    return calls.run(work)
  }
  const readFile: FilesApi["readFile"] = async (path, asked = {}) => {
    checkLimit(asked)
    const { signal, maxBytes } = asked
    signal?.throwIfAborted()
    return unlessAborted(
      run((all) => all.read(path, maxBytes, signal)),
      signal,
    )
  }
  const write = async (path: string, order: WriteOrder): Promise<void> =>
    run((all) => all.write(path, order))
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
      return run((all) => all.remove(path, expected))
    },
    mkdirp: async (path) => run(({ store }) => store.ways.makeDirs(path)),
    move: async (from, to) => run(({ store }) => store.tree.move(from, to)),
    chmod: async (path, mode) => {
      checkMode(mode)
      await run(({ store }) => store.tree.chmod(path, mode))
    },
    listFiles: async (path = "/") => run(({ store }) => store.tree.paths(path)),
    stat: async (path, { follow = true } = {}) => run((all) => all.stat(path, follow)),
    lookup: async (path) => run((all) => all.lookup(path)),
    resolvePath: async (path) => run((all) => all.resolve(path)),
    sync: async () => run((all) => all.sync()),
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
