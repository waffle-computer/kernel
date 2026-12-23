/** A runtime on the new kernel, from its start to its end. It is put together from the groups' calls here, and nowhere else. */
import type { RuntimeOptions } from "../../../runtime.ts"
import { RuntimeStartupStage as Stage } from "../../../vfs/shared/startup-stage.ts"
import { unlessAborted } from "../own/aborts.ts"
import { Ending } from "../own/ending.ts"
import { Notices } from "../own/notices.ts"
import { PageProcess } from "../own/process.ts"
import { PageStore } from "../own/store.ts"
import { bootOf } from "./boot.ts"
import { CATALOG_OPTIONS, catalogOf } from "./catalog.ts"
import { filesOf } from "./files.ts"
import { joined } from "./joined.ts"
import { lateFilesOf } from "./late-files.ts"
import { readLife } from "./life/options.ts"
import { Ownership, ownershipOf } from "./life/ownership.ts"
import { takePage } from "./life/page-owner.ts"
import { stagesOf } from "./life/stages.ts"
import { foldersOf, MOUNT_OPTIONS, mountsOf } from "./mounts.ts"
import { networkOf } from "./network.ts"
import { refuse } from "./not-built.ts"
import { errorsOf, OBSERVE_OPTIONS, observeOf } from "./observe.ts"
import type {
  KernelFilesystem,
  KernelRuntime,
  Life,
  Machine,
  Page,
  Started,
  StartMachine,
} from "./page.ts"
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
type LifeApi = Pick<KernelRuntime, "disposed" | "dispose" | "onDispose">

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
): KernelRuntime {
  const leavePage = takePage()
  try {
    return runtimeOf(options, start, leavePage)
  } catch (error) {
    leavePage()
    throw error
  }
}
function runtimeOf(
  options: RuntimeOptions,
  start: StartMachine,
  leavePage: () => void,
): KernelRuntime {
  refuse(options, OPTIONS)
  refuse(options, CATALOG_OPTIONS)
  refuse(options, MOUNT_OPTIONS)
  refuse(options, UNREAD_OPTIONS)
  refuse(options.filesystem ?? {}, FILE_OPTIONS)
  refuse(options.filesystem ?? {}, MOUNT_OPTIONS)
  const plan = readLife(options)
  const ending = new Ending()
  const waited = waitedFor(ending.signal, plan.signal)
  const life: Life = {
    plan,
    ownership: new Ownership(),
    tellStage: stagesOf(options, ending.signal),
    signal: waited.signal,
  }
  const started = begin(options, start, life).finally(waited.leave)
  // Each call tells of a failed start. Without one, nobody has to hear of it.
  started.catch(() => {})
  const page: Page = { options, ending, started, life }
  return joined(
    lifeOf(page, leavePage),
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

async function begin(options: RuntimeOptions, start: StartMachine, life: Life): Promise<Started> {
  try {
    life.signal.throwIfAborted()
    const started = await furnished(await start(options, errorsOf(options), life), life)
    life.tellStage(Stage.Ready)
    return started
  } catch (error) {
    life.tellStage(Stage.Failed, error)
    throw error
  }
}
/** The page becomes a process of the system. */
async function furnished(machine: Machine, { signal }: Life): Promise<Started> {
  const { kernel, files, image, prepare } = machine
  const notices = new Notices(kernel.words)
  try {
    const opening = PageProcess.open(kernel, files, image, notices, prepare)
    const process = await unlessAborted(opening, signal)
    return { ...machine, notices, process, store: new PageStore(files) }
  } catch (error) {
    notices.stop()
    await machine.stop()
    throw error
  }
}
/**
 * One signal for the start out of those that end it. It listens only while the start goes on: WebKit keeps a page for good that
 * listens to an `AbortSignal.any`, and the page's own signal may live longer than its runtime.
 */
function waitedFor(
  ...signals: readonly (AbortSignal | undefined)[]
): Pick<Life, "signal"> & { readonly leave: () => void } {
  const all = signals.filter((signal) => signal !== undefined)
  const waited = new AbortController()
  const stop = (): void => waited.abort(all.find(({ aborted }) => aborted)?.reason)
  for (const signal of all) signal.addEventListener("abort", stop)
  if (all.some(({ aborted }) => aborted)) stop()
  return {
    signal: waited.signal,
    leave: () => {
      for (const signal of all) signal.removeEventListener("abort", stop)
    },
  }
}

function lifeOf({ ending, started }: Page, leave: () => void): LifeApi {
  // A start that failed has left nothing to end.
  const all = (): Promise<Started | undefined> => started.catch(() => undefined)
  const kill = async (): Promise<void> => (await all())?.process.endPrograms()
  return {
    get disposed() {
      return ending.hasBegun
    },
    onDispose: (hook) => ending.onDispose(hook),
    dispose: () => ending.end({ kill, save: async () => save(await all()), leave }),
  }
}
async function save(started: Started | undefined): Promise<void> {
  if (!started) return
  const { process, notices, stop } = started
  await process.stop()
  notices.stop()
  if (!(await stop())) throw new Error("The runtime ended before all files were saved")
}
