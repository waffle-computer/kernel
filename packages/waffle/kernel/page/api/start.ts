/** A runtime on the new kernel, from its start to its end. It is put together from the groups' calls here, and nowhere else. */
import type { RuntimeOptions } from "../../../runtime.ts"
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
import { networkOf } from "./network.ts"
import { refuse } from "./not-built.ts"
import { errorsOf, OBSERVE_OPTIONS, observeOf } from "./observe.ts"
import type { KernelFilesystem, KernelRuntime, Page, StartMachine } from "./page.ts"
import { programsOf } from "./programs.ts"
import { rootedOf } from "./rooted.ts"
import { soundOf } from "./sound.ts"
import { openStreams } from "./streams.ts"
import { terminalsOf } from "./terminals.ts"
import { pixelsOf, windowsOf } from "./windows.ts"

export { runtimeAvailability } from "./life/page-owner.ts"

/** Options that this group will read. */
const OPTIONS = ["workers"] as const
/** The states of the files belong to the calls about files. */
const FILE_OPTIONS = ["onStateChange"] as const
/** One of the options on that list is read here, see `stagesOf`. */
const UNREAD_OPTIONS = OBSERVE_OPTIONS.filter((name) => name !== "onStartupStage")

/** The page loads the kernel's code only now. */
const startLater: StartMachine = async (options, onError, life) =>
  (await import("../own/machine.ts")).startMachine(options, onError, life)

/**
 * The runtime can be used at once. Its calls wait for the start, and reject when that fails. A page has one at a time, and a wrong
 * option throws here, with nothing left to end.
 */
export function createRuntime(
  options: RuntimeOptions = {},
  start: StartMachine = startLater,
  view: PageView | undefined = pageView(),
): KernelRuntime {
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
): KernelRuntime {
  refuse(options, OPTIONS)
  refuse(options, CATALOG_OPTIONS)
  refuse(options, MOUNT_OPTIONS)
  refuse(options, UNREAD_OPTIONS)
  refuse(options.filesystem ?? {}, FILE_OPTIONS)
  refuse(options.filesystem ?? {}, MOUNT_OPTIONS)
  const around = { start, view, leavePage, onError: errorsOf(options) }
  const { page, api } = live(options, readLife(options), around)
  return joined(
    api,
    programsOf(page, openStreams),
    catalogOf(page),
    terminalsOf(page),
    bootOf(page),
    mountsOf(page),
    networkOf(page),
    observeOf(page),
    windowsOf(page),
    soundOf(page),
    { filesystem: filesystemOf(page) },
  )
}
const filesystemOf = (page: Page): KernelFilesystem =>
  joined(
    ownershipOf(page),
    filesOf(page),
    rootedOf(page),
    lateFilesOf(page),
    foldersOf(page),
    pixelsOf(page),
  )
