/** A runtime's life: its start with all that can end it early, and its end. */
import { defaultSharedMemoryPlatform, validateDeclaration } from "../../../../memory/platform.ts"
import {
  pageSharedMemoryLedger,
  type RuntimeReservations,
} from "../../../../memory/reservations.ts"
import type { Runtime, RuntimeOptions } from "../../../../runtime.ts"
import { OPFS_VFS, VfsError, VfsErrorCode } from "../../../../vfs/runtime-error.ts"
import { RuntimeStartupStage as Stage } from "../../../../vfs/shared/startup-stage.ts"
import { CountedMemory } from "../../counted-memory.ts"
import { hasLostVolume, lossOf } from "../../loss.ts"
import { Ending } from "../../own/ending.ts"
import { LastCalls } from "../../own/last-calls.ts"
import { Supplies } from "../../own/supplies.ts"
import { loading } from "../../runtime-files.ts"
import type { StartLimit } from "../../start-limit.ts"
import { vouchForAll } from "../catalog/receipts.ts"
import { sharedDirectories } from "../mounts/directories.ts"
import type { Life, Machine, Page, Started, StartMachine } from "../page.ts"
import { Use } from "../use.ts"
import type { LifePlan } from "./options.ts"
import { Ownership } from "./ownership.ts"
import { type PageView, Parking } from "./parking.ts"
import { stagesOf } from "./stages.ts"
import { Fate, tellOfVolume } from "./volume-news.ts"

const NOT_SAVED = "The runtime ended before all files were saved"
/** The volume's file has the name that the app gave it, but escaped. */
const notSaved = (volume: string | undefined): string =>
  volume === undefined ? NOT_SAVED : `${NOT_SAVED} in the workspace "${decodeURIComponent(volume)}"`
export type LifeApi = Pick<Runtime, "disposed" | "dispose" | "onDispose">
type LoadFurnished = () => Promise<Pick<typeof import("../../own/furnished.ts"), "furnished">>
const loadFurnished: LoadFurnished = () => import("../../own/furnished.ts")

/** What a runtime needs of its page. */
export interface Surroundings {
  readonly start: StartMachine
  /** Undefined where nobody looks at anything, as in a test. */
  readonly view: PageView | undefined
  /** Hears of what no call can answer with. */
  readonly onError: (error: unknown) => void
  /** Lets another runtime have the page. */
  readonly leavePage: () => void
  /** Only a test has its own ones. */
  readonly load?: LoadFurnished
  readonly startLimit?: StartLimit
}
/** Starts it. What it answers is there at once, and `page.started` says how the start went. */
export function live(
  options: RuntimeOptions,
  plan: LifePlan,
  around: Surroundings,
): { readonly page: Page; readonly api: LifeApi } {
  const { view, leavePage } = around
  // First, because a wrong declaration of the memory throws, and nobody would end the others.
  const memory = new CountedMemory(openLedger(options))
  const ending = new Ending()
  // Files in memory are of no use to anybody else.
  const parking = view && plan.volume !== undefined ? new Parking(view, plan.park) : undefined
  const waited = waitedFor(ending.signal, plan.signal, parking?.gaveUp)
  const lastCalls = new LastCalls(plan.shutdownTimeoutMs, ending.signal, waited.signal)
  const life: Life = {
    name: `page-${crypto.randomUUID()}`,
    plan,
    ownership: new Ownership(),
    ...stagesOf(options, ending.signal),
    memory,
    lastCalls,
    ending: ending.signal,
    signal: waited.signal,
  }
  const supplies = new Supplies()
  const started = begin(options, around, { life, ending, parking, supplies }).finally(waited.leave)
  // Each call tells of a failed start. Without one, nobody has to hear of it.
  started.catch(() => {
    parking?.stop()
    life.memory.endUnused()
  })
  const use = new Use()
  const directories = sharedDirectories(started, ending)
  const page: Page = {
    options,
    ending,
    started,
    life,
    supplies,
    use,
    directories,
    installed: started,
  }
  return { page, api: apiOf(page, leavePage, parking) }
}

/** The page's list of all shared memory, which outlives a runtime. */
function openLedger({ sharedMemory }: RuntimeOptions): RuntimeReservations {
  const platform =
    sharedMemory === undefined ? defaultSharedMemoryPlatform : validateDeclaration(sharedMemory)
  return pageSharedMemoryLedger(platform).openRuntime(platform)
}

/** What a start needs of its runtime. */
interface Beginning extends Pick<Page, "life" | "ending" | "supplies"> {
  readonly parking: Parking | undefined
}
async function begin(
  options: RuntimeOptions,
  { start, onError, load = loadFurnished, startLimit }: Surroundings,
  { life, ending, parking, supplies }: Beginning,
): Promise<Started> {
  try {
    life.signal.throwIfAborted()
    // Beside what starts the Workers, so that nobody waits for one after the other.
    const rest = load()
    // It counts once it is waited for.
    rest.catch(() => {})
    if (life.plan.volume !== undefined) tellOfVolume({ fate: Fate.Starting, life: life.name })
    const machine = await start(options, onError, life, supplies)
    parking?.opened(machine.files.w)
    const started = await orStopped(machine, { ending, life }, async () => {
      vouchForAll(machine, life.plan.receipts)
      // The browser doesn't say which file it waits for, so the error names this one, which has asked.
      const { furnished } = await loading((get) => get(() => rest, import.meta.url), {
        signal: life.signal,
        startLimit,
      })
      return furnished(machine, life, onError)
    })
    life.tellStage(Stage.Ready)
    return started
  } catch (cause) {
    const { isLost, lost } = life.ownership
    // Without its volume a start fails with whatever it needs next from it.
    const error = isLost ? lost.reason : cause
    life.tellStage(Stage.Failed, error)
    throw error
  }
}
/** What `work` answers. When it fails, the machine is stopped, and why it failed is what the calls tell. */
async function orStopped<T>(
  { files, stop }: Machine,
  { ending, life }: Pick<Page, "ending" | "life">,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work()
  } catch (error) {
    // The disk Worker marks its end before the page hears of it, and nobody tells the page any more once the machine stops.
    if (hasLostVolume(files)) life.ownership.lose(lossOf(files.w))
    // What goes wrong here is for `dispose()`, which asks for that end again.
    await stop().catch(() => ending.onClose(async () => void (await stop())))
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

function apiOf(
  { ending, started, life }: Page,
  leavePage: () => void,
  parking: Parking | undefined,
): LifeApi {
  // A start that failed has left nothing to end.
  const all = (): Promise<Started | undefined> => started.catch(() => undefined)
  const kill = async (): Promise<void> => (await all())?.process.endPrograms()
  const leave = (): void => {
    parking?.stop()
    life.memory.endUnused()
    leavePage()
  }
  return {
    get disposed() {
      return ending.hasBegun
    },
    onDispose: (hook) => ending.onDispose(hook),
    dispose: () => {
      parking?.end(life.ownership.isLost)
      return ending.end({ kill, save: async () => save(await all(), life.plan.volume), leave })
    },
  }
}
async function save(started: Started | undefined, volume: string | undefined): Promise<void> {
  if (!started) return
  const { process, notices, stop } = started
  await process.stop()
  notices.stop()
  if (!(await stop())) throw new VfsError(VfsErrorCode.OwnerLost, OPFS_VFS, notSaved(volume))
}
