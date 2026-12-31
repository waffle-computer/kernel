/**
 * One page of the site, with an app that shares its workspace with other tabs. Its presence, its runtime's life and the way it
 * starts, hurries and ends its disk Worker are the kernel's own. Only the tables, the programs and the other Workers are missing.
 */
import type { Life, Machine } from "../../../kernel/page/api/page.ts"
import { readLife } from "../../../kernel/page/api/life/options.ts"
import { takePage } from "../../../kernel/page/api/life/page-owner.ts"
import { pageView } from "../../../kernel/page/api/life/parking.ts"
import { live } from "../../../kernel/page/api/life/run.ts"
import { joinWorkspace } from "../../../kernel/page/api/tabs.ts"
import { Busy, type OwnDiskSetup } from "../../../kernel/page/disk-messages.ts"
import { errorOf } from "../../../kernel/page/disk-errors.ts"
import { lossOf, type mustHaveVolume } from "../../../kernel/page/loss.ts"
import { NeedsReload } from "../../../kernel/page/needs-reload.ts"
import { diskEnded, type OwnDisk } from "../../../kernel/page/own-disk.ts"
import { startOwnDisk } from "../../../kernel/page/start-own.ts"
import type { LeaderRuntime, PresenceStartup } from "../../../kernel/page/types/tabs.ts"
import { TABLES_VERSION } from "../../../kernel/tables-version.ts"
import { unlessAborted } from "../../../kernel/late/aborts.ts"
import { lifeLock, watchSite } from "../../../store/disk/disk-watch.ts"
import { KeptLock, whenReleased } from "../../../store/disk/web-locks.ts"
import { OPFS_VFS, OwnerLossReason, VfsError, VfsErrorCode } from "../../../vfs/runtime-error.ts"
import { change, format } from "./light-tables.ts"
import { AT, HANDOFF_MS, Over, type PageSetup, WORKSPACE } from "./protocol.ts"

let presence: ReturnType<typeof joinWorkspace> | undefined
/** The words of the runtime that the page has now. */
let words: Int32Array | undefined

export function join(setup: PageSetup): void {
  const { hears } = setup
  const joined = joinWorkspace(WORKSPACE, { start: (startup) => start(setup, startup) })
  presence = joined
  let lease: AbortSignal | undefined
  const tell = (): void => {
    const { signal } = joined.lease ?? {}
    if (signal && signal !== lease) listen(signal, (reason) => hears.over(Over.Lease, reason))
    lease = signal
    hears.changed(joined.state, signal !== undefined)
  }
  joined.onChange = tell
  tell()
}
export const leave = (): Promise<void> => presence!.leave()
export const publish = (state: number): void => presence!.lease?.publish(state)
export const seen = (): unknown => presence!.view?.state
/** Its programs have not ended. */
export const hasRuntime = (): boolean => words !== undefined
/** A program of this page changes a file. */
export const write = (): void => void (words && change(words))

const listen = (signal: AbortSignal, hear: (reason: unknown) => void): void =>
  signal.addEventListener("abort", () => hear(signal.reason), { once: true })

/** The app's start, as `JoinWorkspaceOptions` describes it. */
async function start(setup: PageSetup, startup: PresenceStartup): Promise<LeaderRuntime> {
  const { hears, parks } = setup
  hears.starts()
  let isSettled = false
  // The presence ends every start that is over in the same way, and nobody listens to one that has answered.
  listen(startup.signal, (reason) => {
    if (!isSettled) hears.over(Over.Start, reason)
  })
  const options = {
    filesystem: { storage: "opfs", name: WORKSPACE },
    workspaceOwnership: {
      onBusy: Busy.Wait,
      park: parks ? "hidden" : "never",
      signal: startup.signal,
      handoffTimeoutMs: HANDOFF_MS,
    },
    onStartupStage: startup.onStartupStage,
  } as const
  const { page, api } = live(options, readLife(options), {
    start: (_options, onError, life) => startMachine(setup, onError, life),
    view: pageView(),
    onError: (error) => console.error(error),
    leavePage: takePage(),
  })
  try {
    await page.started
  } catch (error) {
    await api.dispose()
    throw error
  } finally {
    isSettled = true
  }
  hears.ready()
  return api
}

/** What the runtime asks of its files before it uses them. */
type PlayedFiles = Parameters<typeof mustHaveVolume>[0]
/** All that a runtime has beside its files, see `LEFT_OUT` in `suite.ts`. */
const NO_PROGRAMS = {
  process: { stop: async () => {}, endPrograms: async () => {} },
  notices: { stop: () => {} },
}

/** No disk Worker here makes calls. */
const NO_CORE = {} as OwnDiskSetup["core"]

/** What `System` does for the volume, and nothing else of it. */
async function startMachine(
  { startDisk, installMs, hears, databases }: PageSetup,
  onError: (error: unknown) => void,
  { name: life, plan, ownership, tellStage, memory, signal }: Life,
): Promise<Machine> {
  const shared = memory.make(AT.base * Int32Array.BYTES_PER_ELEMENT + AT.bytes)
  const w = new Int32Array(shared)
  format(w)
  const pageLock = new KeptLock(navigator.locks, life)
  const setup = {
    version: TABLES_VERSION,
    memory: shared,
    at: AT,
    core: NO_CORE,
    name: plan.volume!,
    life,
    pageLock: life,
    memoryPages: 0,
  }
  const watchEnd = new AbortController()
  let isLost = false
  let isStopped = false
  const stop = async (own: OwnDisk, gone: Promise<void>): Promise<true | string> => {
    isStopped = true
    // Its programs have ended.
    words = undefined
    const isKept = await own.close({ w, at: AT }, plan.shutdownTimeoutMs, gone)
    watchEnd.abort()
    const isFree = own.end()
    pageLock.release()
    await isFree
    return isKept || isLost || "The disk did not save the files."
  }
  try {
    await unlessAborted(pageLock.held, signal)
    const { onBusy, reloadGraceMs, handoffTimeoutMs } = plan
    const own = await startOwnDisk(
      { ...setup, programs: [], patience: { onBusy, reloadGraceMs, handoffTimeoutMs } },
      pageLock,
      { source: startDisk, tellStage, onError, signal },
    )
    words = w
    hears.opens(w)
    const gone = Promise.race([whenReleased(navigator.locks, lifeLock(life)), own.whenLost])
    const lost = gone.then(() => {
      if (isStopped) return
      isLost = true
      ownership.lose(lossOf(w, own.trouble))
    })
    void watchSite(w, watchEnd.signal, databases)
    // The runtime's first files, and its first programs.
    change(w)
    const installing = new Promise((resolve) => setTimeout(resolve, installMs))
    const failed = lost.then(() => {
      throw own.trouble ? errorOf(own.trouble) : diskEnded()
    })
    failed.catch(() => {})
    try {
      await unlessAborted(Promise.race([installing, failed]), signal)
    } catch (error) {
      await stop(own, gone)
      throw error
    }
    // No kernel looks at tables here, so nothing finds them broken.
    const files: PlayedFiles = { w, isLost: false, isDurable: true, mustBeWhole: () => {} }
    return { ...NO_PROGRAMS, files, stop: () => stop(own, gone) } as unknown as Machine
  } catch (cause) {
    pageLock.release()
    const error =
      cause instanceof NeedsReload
        ? new VfsError(VfsErrorCode.OwnerLost, OPFS_VFS, cause.message)
        : cause
    if (error instanceof VfsError && error.code === VfsErrorCode.OwnerLost)
      ownership.lose({ reason: OwnerLossReason.StorageLost, message: error.message })
    throw error
  }
}
