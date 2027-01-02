/** A runtime on the new kernel, from its start to its end. It is put together from the groups' calls here, and nowhere else. */
import type { Runtime, RuntimeOptions } from "../../../runtime.ts"
import type { RuntimeFilesystem } from "../types/files.ts"
import { fetchModule } from "../first-core.ts"
import { FirstWorkers } from "../first-workers.ts"
import { fetchJson, FirstFiles, loadScript } from "../runtime-files.ts"
import { makeSiteEntry } from "../site-entry.ts"
import type { StartLimit } from "../start-limit.ts"
import { bootOf } from "./boot.ts"
import { CATALOG_OPTIONS, catalogOf } from "./catalog.ts"
import { filesOf } from "./files.ts"
import { joined } from "./joined.ts"
import { lateFilesOf } from "./late-files.ts"
import { readLife } from "./life/options.ts"
import { ownershipOf } from "./life/ownership.ts"
import { sharesMemory, takePage } from "./life/page-owner.ts"
import { type PageView, pageView } from "./life/parking.ts"
import { live } from "./life/run.ts"
import { foldersOf, mountsOf } from "./mounts.ts"
import { networkFor, networkOf } from "./network.ts"
import type { OpenGateway } from "./network/way-out.ts"
import { startOnHost } from "./node.ts"
import { refuse } from "./not-built.ts"
import { errorsOf, observeOf } from "./observe.ts"
import type { Page, StartMachine } from "./page.ts"
import { programsOf } from "./programs.ts"
import { rootedOf } from "./rooted.ts"
import { soundOf } from "./sound.ts"
import { openStreams } from "./streams.ts"
import { terminalsOf } from "./terminals.ts"
import { pixelsOf, windowsOf } from "./windows.ts"

export { runtimeAvailability } from "./life/page-owner.ts"

/** Workers for sound, which that group will start. */
const WORKER_OPTIONS = ["media", "audioWorklet"] as const

/**
 * What starts the Workers is loaded only when a runtime starts, and the first Workers load beside it. A server that doesn't answer
 * holds neither the start nor the end up.
 */
export const startWith =
  (
    get: () => Promise<{ readonly startMachine: StartMachine }>,
    startLimit?: StartLimit,
  ): StartMachine =>
  async (options, onError, life, supplies) => {
    const { plan, signal, lockWaiting } = life
    const { program, disk, core, manifest } = plan.sources
    const first = new FirstWorkers()
    const files = new FirstFiles()
    // That may take for as long as a person looks at the other tab.
    void lockWaiting.then(first.end)
    // The browser may stop a page that is left before the start has ended everything else.
    signal.addEventListener("abort", first.end, { once: true })
    signal.addEventListener("abort", files.end, { once: true })
    try {
      // All program downloads wait for this small list. Ask before the Worker scripts and the core compete with it.
      const getManifest = manifest === undefined ? undefined : files.begin(fetchJson, manifest)
      if (plan.volume !== undefined) first.begin(disk)
      first.begin(program)
      const getModule = files.begin(fetchModule, core())
      const { startMachine } = await loadScript(get, import.meta.url, { signal, startLimit })
      const begun = { ...life, makeWorker: first.make, getModule, getManifest }
      return await startMachine(options, onError, begun, supplies)
    } finally {
      first.end()
      files.end()
    }
  }
const startInPage = startWith(() => import("../own/machine.ts"))
const startLater: StartMachine = (...given) => {
  if (!("document" in globalThis)) return startOnHost(...given)
  void makeSiteEntry()
  return startInPage(...given)
}

/**
 * The runtime can be used at once. Its calls wait for the start, and reject when that fails. A page has one at a time. A wrong
 * option throws here, with nothing left to end, and so does a page that can't share memory.
 */
export function createRuntime(
  options: RuntimeOptions = {},
  start: StartMachine = startLater,
  view: PageView | undefined = pageView(),
  hasSharedMemory = sharesMemory(),
): Runtime {
  if (!hasSharedMemory)
    throw new Error("Page runtime requires SharedArrayBuffer and cross-origin isolation")
  const leavePage = takePage()
  try {
    return runtimeOf(options, start, view, leavePage)
  } catch (error) {
    leavePage()
    throw error
  }
}
function runtimeOf(
  options: RuntimeOptions,
  start: StartMachine,
  view: PageView | undefined,
  leavePage: () => void,
): Runtime {
  const { workers, files, sharedMemory } = options
  refuse(workers ?? {}, WORKER_OPTIONS)
  refuse(options, CATALOG_OPTIONS)
  const around = { start, view, leavePage, onError: errorsOf(options) }
  const machine = { workers, files, sharedMemory }
  const { page, api } = live(machine, readLife(options, machine), around)
  const windows = windowsOf(page)
  const startNetwork = networkFor(page, windows.programs)
  const openGateway: OpenGateway = async (egress) => {
    // A command may come so far only when the network has ended already.
    page.ending.mustGoOn()
    return (await startNetwork()).openGateway(egress)
  }
  return joined(
    api,
    programsOf(page, openStreams, openGateway, windows.programs),
    catalogOf(page, view !== undefined),
    terminalsOf(page),
    bootOf(page, openGateway, windows.programs),
    mountsOf(page),
    networkOf(page, startNetwork),
    observeOf(page),
    windows.api,
    soundOf(page),
    { filesystem: filesystemOf(page) },
  )
}
const filesystemOf = (page: Page): RuntimeFilesystem =>
  joined(
    ownershipOf(page),
    filesOf(page),
    rootedOf(page),
    lateFilesOf(page),
    foldersOf(page),
    pixelsOf(page),
  )
