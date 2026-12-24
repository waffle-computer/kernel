/** A runtime on the new kernel, from its start to its end. It is put together from the groups' calls here, and nowhere else. */
import type { RuntimeAvailability } from "../../../core/control/page-owner.ts"
import type { PreparedReceipt } from "../../../core/wasi/prepared-receipt.ts"
import type { Runtime, RuntimeOptions } from "../../../runtime.ts"
import { Ending } from "../own/ending.ts"
import { Notices } from "../own/notices.ts"
import { PageProcess } from "../own/process.ts"
import { PageStore } from "../own/store.ts"
import { Supplies } from "../own/supplies.ts"
import type { RuntimeFilesystem } from "../types/files.ts"
import { bootOf } from "./boot.ts"
import { CATALOG_OPTIONS, catalogOf } from "./catalog.ts"
import { receiptsOf, vouchForAll } from "./catalog/receipts.ts"
import { filesOf } from "./files.ts"
import { joined } from "./joined.ts"
import { lateFilesOf } from "./late-files.ts"
import { foldersOf, MOUNT_OPTIONS, mountsOf } from "./mounts.ts"
import { networkOf } from "./network.ts"
import { startOnHost } from "./node.ts"
import { notBuilt, refuse } from "./not-built.ts"
import { errorsOf, OBSERVE_OPTIONS, observeOf } from "./observe.ts"
import type { Page, Started, StartMachine } from "./page.ts"
import { programsOf } from "./programs.ts"
import { rootedOf } from "./rooted.ts"
import { soundOf } from "./sound.ts"
import { openStreams } from "./streams.ts"
import { terminalsOf } from "./terminals.ts"
import { pixelsOf, windowsOf } from "./windows.ts"

/** Options that this group will read. */
const OPTIONS = ["workers", "workspaceOwnership", "timezone"] as const
const FILE_OPTIONS = [
  "onBusy",
  "workspaceOwnership",
  "machineId",
  "timezone",
  "onStateChange",
  "shutdownTimeoutMs",
] as const
type LifeApi = Pick<Runtime, "disposed" | "dispose" | "onDispose">
type OwnershipApi = Pick<
  RuntimeFilesystem,
  "machineId" | "onOwnershipLost" | "ownershipLost" | "ready" | "timezone"
>

/** The page loads the kernel's code only now. */
const startInPage: StartMachine = async (...given) =>
  (await import("../own/machine.ts")).startMachine(...given)
const startLater: StartMachine = (...given) =>
  "document" in globalThis ? startInPage(...given) : startOnHost(...given)

/** The runtime can be used at once. Its calls wait for the start, and reject when that fails. */
export function createRuntime(
  options: RuntimeOptions = {},
  start: StartMachine = startLater,
): Runtime {
  refuse(options, OPTIONS)
  refuse(options, CATALOG_OPTIONS)
  refuse(options, MOUNT_OPTIONS)
  refuse(options, OBSERVE_OPTIONS)
  refuse(options.filesystem ?? {}, FILE_OPTIONS)
  refuse(options.filesystem ?? {}, MOUNT_OPTIONS)
  const receipts = receiptsOf(options.preparedReceipts)
  const supplies = new Supplies()
  const started = begin(options, start, supplies, receipts)
  const page: Page = { options, ending: new Ending(), started, supplies, installed: started }
  // Each call tells of a failed start. Without one, nobody has to hear of it.
  page.started.catch(() => {})
  return joined(
    lifeOf(page),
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
const filesystemOf = (page: Page): RuntimeFilesystem =>
  joined(
    ownershipOf(page),
    filesOf(page),
    rootedOf(page),
    lateFilesOf(page),
    foldersOf(page),
    pixelsOf(page),
  )

async function begin(
  options: RuntimeOptions,
  start: StartMachine,
  supplies: Supplies,
  receipts: readonly PreparedReceipt[],
): Promise<Started> {
  const machine = await start(options, errorsOf(options), supplies)
  const { kernel, files, image } = machine
  const notices = new Notices(kernel.words)
  try {
    vouchForAll(image, receipts)
    const process = await PageProcess.open(kernel, files, image, notices)
    return { ...machine, notices, process, store: new PageStore(files, machine.filesInRust) }
  } catch (error) {
    notices.stop()
    await machine.stop()
    throw error
  }
}

function lifeOf({ ending, started }: Page): LifeApi {
  // A start that failed has left nothing to end.
  const all = (): Promise<Started | undefined> => started.catch(() => undefined)
  const kill = async (): Promise<void> => (await all())?.process.endPrograms()
  return {
    get disposed() {
      return ending.hasBegun
    },
    onDispose: (hook) => ending.onDispose(hook),
    dispose: () => ending.end({ kill, save: async () => save(await all()) }),
  }
}
async function save(started: Started | undefined): Promise<void> {
  if (!started) return
  const { process, notices, stop } = started
  await process.stop()
  notices.stop()
  if (!(await stop())) throw new Error("The runtime ended before all files were saved")
}

function ownershipOf(page: Page): OwnershipApi {
  return {
    ready: async (signal) => {
      page.ending.mustGoOn()
      if (signal) return notBuilt("filesystem.ready with a signal")()
      await page.started
    },
    onOwnershipLost: undefined,
    machineId: undefined,
    get ownershipLost() {
      return notBuilt("filesystem.ownershipLost")()
    },
    get timezone() {
      return notBuilt("filesystem.timezone")()
    },
  }
}
export const runtimeAvailability: () => RuntimeAvailability = notBuilt("runtimeAvailability")
