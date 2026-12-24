/** A runtime on the new kernel, from its start to its end. It is put together from the groups' calls here, and nowhere else. */
import type { Runtime, RuntimeOptions } from "../../../runtime.ts"
import type { RuntimeFilesystem } from "../types/files.ts"
import { loading } from "../runtime-files.ts"
import type { StartLimit } from "../start-limit.ts"
import { bootOf } from "./boot.ts"
import { CATALOG_OPTIONS, catalogOf } from "./catalog.ts"
import { filesOf } from "./files.ts"
import { joined } from "./joined.ts"
import { lateFilesOf } from "./late-files.ts"
import { readLife } from "./life/options.ts"
import { ownershipOf } from "./life/ownership.ts"
import { takePage } from "./life/page-owner.ts"
import { type PageView, pageView } from "./life/parking.ts"
import { live } from "./life/run.ts"
import { foldersOf, MOUNT_OPTIONS, mountsOf } from "./mounts.ts"
import { networkFor, networkOf } from "./network.ts"
import type { OpenGateway } from "./network/way-out.ts"
import { startOnHost } from "./node.ts"
import { refuse } from "./not-built.ts"
import { errorsOf, OBSERVE_OPTIONS, observeOf } from "./observe.ts"
import type { Page, StartMachine } from "./page.ts"
import { programsOf } from "./programs.ts"
import { rootedOf } from "./rooted.ts"
import { soundOf } from "./sound.ts"
import { openStreams } from "./streams.ts"
import { terminalsOf } from "./terminals.ts"
import { pixelsOf, windowsOf } from "./windows.ts"

export { runtimeAvailability } from "./life/page-owner.ts"

/** Workers for windows and sound, which those groups will start. */
const WORKER_OPTIONS = ["display", "media", "audioWorklet"] as const
/** Two options on that list are read here, see `live`. */
const READ_OPTIONS: ReadonlySet<string> = new Set(["onStartupStage", "sharedMemory"])
const UNREAD_OPTIONS = OBSERVE_OPTIONS.filter((name) => !READ_OPTIONS.has(name))

/**
 * What starts the Workers is loaded only when a runtime starts. A server that doesn't answer holds neither the start nor the end up.
 * The browser doesn't say which file it waits for, so the error names this one, which has asked. It doesn't tell of pieces either.
 */
export const startWith =
  (
    get: () => Promise<{ readonly startMachine: StartMachine }>,
    startLimit?: StartLimit,
  ): StartMachine =>
  async (options, onError, life, supplies) => {
    const { startMachine } = await loading((load) => load(get, import.meta.url), {
      signal: life.signal,
      startLimit,
    })
    return startMachine(options, onError, life, supplies)
  }
const startInPage = startWith(() => import("../own/machine.ts"))
const startLater: StartMachine = (...given) =>
  "document" in globalThis ? startInPage(...given) : startOnHost(...given)

/**
 * The runtime can be used at once. Its calls wait for the start, and reject when that fails. A page has one at a time, and a wrong
 * option throws here, with nothing left to end.
 */
export function createRuntime(
  options: RuntimeOptions = {},
  start: StartMachine = startLater,
  view: PageView | undefined = pageView(),
): Runtime {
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
  refuse(options.workers ?? {}, WORKER_OPTIONS)
  refuse(options, CATALOG_OPTIONS)
  refuse(options, MOUNT_OPTIONS)
  refuse(options, UNREAD_OPTIONS)
  refuse(options.filesystem ?? {}, MOUNT_OPTIONS)
  const around = { start, view, leavePage, onError: errorsOf(options) }
  const { page, api } = live(options, readLife(options), around)
  const startNetwork = networkFor(page)
  const openGateway: OpenGateway = async (egress) => (await startNetwork()).openGateway(egress)
  return joined(
    api,
    programsOf(page, openStreams, openGateway),
    catalogOf(page),
    terminalsOf(page),
    bootOf(page),
    mountsOf(page),
    networkOf(page, startNetwork),
    observeOf(page),
    windowsOf(page),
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
