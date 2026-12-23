/** The plain file calls of the page. They act as root, on the whole file tree. */
import { StoreErrno as Errno } from "../../core.ts"
import { KernelError } from "../own/process.ts"
import type { PageStore } from "../own/store.ts"
import type { RuntimeFilesystem } from "../types/files.ts"
import { notBuilt, notBuiltLater, refuse } from "./not-built.ts"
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
const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** Nothing, when there is no such file. */
async function orNothing<T>(work: Promise<T>): Promise<T | undefined> {
  try {
    return await work
  } catch (error) {
    if (error instanceof KernelError && error.errno === Errno.NOENT) return undefined
    throw error
  }
}

export function filesOf(page: Page): FilesApi {
  const store = async (): Promise<PageStore> => {
    page.ending.mustHaveFiles()
    return (await page.started).store
  }
  const readFile: FilesApi["readFile"] = async (path, options = {}) => {
    refuse(options, ["maxBytes", "signal"])
    return orNothing((await store()).read(path))
  }
  const toString = (bytes: Uint8Array | undefined): string | undefined =>
    bytes && decoder.decode(bytes)
  return {
    readFile,
    readText: async (path, options) => toString(await readFile(path, options)),
    writeFile: async (path, content, options = {}) => {
      refuse(options, ["mode", "exclusive", "durable", "ifContent"])
      const bytes = typeof content === "string" ? encoder.encode(content) : content.slice()
      await (await store()).write(path, bytes)
    },
    mkdirp: async (path) => (await store()).makeDirs(path),
    remove: async (path, condition) => {
      if (condition) refuse(condition, ["ifContent"])
      return (await store()).remove(path)
    },
    chmod: notBuiltLater("filesystem.chmod"),
    listFiles: notBuiltLater("filesystem.listFiles"),
    lookup: notBuiltLater("filesystem.lookup"),
    move: notBuiltLater("filesystem.move"),
    resolvePath: notBuiltLater("filesystem.resolvePath"),
    stat: notBuiltLater("filesystem.stat"),
    sync: notBuiltLater("filesystem.sync"),
    writeFileDurable: notBuiltLater("filesystem.writeFileDurable"),
    get onStateChange() {
      return undefined
    },
    set onStateChange(listener) {
      if (listener) notBuilt("filesystem.onStateChange")()
    },
    get state() {
      return notBuilt("filesystem.state")()
    },
    get vfs() {
      return notBuilt("filesystem.vfs")()
    },
  }
}
