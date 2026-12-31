/** Starts the system for a runtime under Node or Bun. Its Workers are threads, and what a page gets from its server is on the disk here. */
import type { RuntimeOptions } from "../../runtime.ts"
import { StorageUnavailableError } from "../../vfs/runtime-error.ts"
import type { GetModule } from "../core/source.ts"
import { addFeatures } from "../features.ts"
import { loadImage } from "../late/system-image.ts"
import type { Life, StartMachine } from "../page/api/page.ts"
import { startSystem } from "../page/own/machine.ts"
import { coreIn, type Programs } from "../page/system.ts"
import { Folders } from "./folder/folders.ts"
import { folderOnPage } from "./folder/install.ts"
import { LockTable, locksFrom } from "./locks.ts"
import {
  ADMISSION,
  CORE,
  DISK,
  FORK_TOOL,
  LANE_CORE,
  PROGRAM,
  readBytes,
  readKernel,
} from "./places.ts"
import { Threads } from "./threads.ts"

/** Whoever makes a runtime installs what it is to run. */
const noPrograms = async (): Promise<Programs> => ({
  rows: [],
  image: await loadImage([], nothing),
})
const nothing = (): Promise<never> => Promise.reject(new Error("there is no program"))

const readModule: GetModule = async (address) => {
  const module = WebAssembly.compile(await readKernel(address))
  // Whoever takes it hears of a failure. A start that was given up takes nothing.
  module.catch(() => {})
  return { module }
}
/** Only the first program behind a lane needs the second file. */
const OWN_CORE = coreIn({ core: () => CORE, laneCore: () => LANE_CORE }, readModule)

const stillThere = (threads: number): string =>
  `${threads} threads of the runtime still run. If the process doesn't end by itself, call process.exit()`

/** Each names the module of the next thread of its kind. */
export interface ThreadModules {
  /** For one that runs programs. */
  program(): URL
  /** For the one that keeps the files that have no room in shared memory. */
  disk(): URL
}
const OWN_MODULES: ThreadModules = { program: () => PROGRAM, disk: () => DISK }

/** With these programs from the start. */
export const startWithPrograms =
  (firstPrograms: () => Promise<Programs>, modules = OWN_MODULES): StartMachine =>
  async (options, onError, life, supplies) => {
    mustBePossible(options, life)
    addFeatures([folderOnPage])
    const { ask } = new LockTable()
    const threads = new Threads(ask)
    const whenEnded = async (): Promise<void> => {
      const left = await threads.ended()
      if (left > 0) onError(new Error(stillThere(left)))
    }
    const around = {
      core: OWN_CORE,
      sources: {
        program: () => threads.start(modules.program()),
        disk: () => threads.start(modules.disk()),
        admission: ADMISSION,
        folder: undefined,
        forkTool: () => FORK_TOOL,
      },
      locks: locksFrom(ask),
      firstPrograms,
    }
    try {
      const machine = await startSystem(around, onError, life, supplies)
      const folders = new Folders(machine.kernel, life.memory, threads)
      const stop = async () => {
        try {
          return await machine.stop()
        } finally {
          await whenEnded()
          folders.end()
        }
      }
      return { ...machine, folders, stop }
    } catch (error) {
      await whenEnded()
      throw error
    }
  }
export const startMachine = startWithPrograms(noPrograms)

function mustBePossible({ files, workers }: RuntimeOptions, { plan }: Life): void {
  // Programs wait in WebAssembly for what JavaScript brings.
  if (!("Suspending" in WebAssembly))
    throw new Error("A runtime needs WebAssembly.Suspending, which Node has from version 25 on")
  if (workers)
    throw new TypeError("The option workers is for pages. Node and Bun start their own threads")
  if (files !== undefined)
    throw new TypeError("The option files is for pages. Node and Bun take them from the package")
  if (plan.volume !== undefined)
    throw new StorageUnavailableError('Only a page can keep files with storage: "opfs"')
}

/**
 * `fetch` for a file of this computer, whose address Node's own does not take. It reads the whole file at once: Node keeps a file
 * open that it gives out in pieces as a `Blob`, until its garbage is collected.
 */
export const fetchFile = async (href: string): Promise<Response> =>
  new Response(await readBytes(href))
