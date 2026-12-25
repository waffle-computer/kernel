/** Starts a page's own disk Worker, as often as it takes. */
import { lifeLock } from "../../store/disk/disk-watch.ts"
import { type KeptLock, type Locks, whenReleased } from "../../store/disk/web-locks.ts"
import type { EraseSetup, MemorySetup, OwnDiskSetup, TellStage } from "./disk-messages.ts"
import type { MakeWorker } from "./first-workers.ts"
import { excuse } from "./needs-reload.ts"
import { type DiskHooks, OTHER_LOCKS, OwnDisk } from "./own-disk.ts"
import { sourcesOf, type WorkerSources } from "./sources.ts"
import { type StartLimit, withSecond } from "./start-limit.ts"

export interface DiskStart extends Pick<DiskHooks, "onGoAhead"> {
  readonly sources?: Partial<WorkerSources> | undefined
  readonly makeWorker?: MakeWorker | undefined
  readonly startLimit?: StartLimit
  readonly tellStage?: TellStage
  readonly onError?: (error: unknown) => void
  readonly signal?: AbortSignal
  readonly locks?: Locks
}
/** Resolves when the volume is mounted, or erased, or when a Worker keeps files in its memory. */
export async function startOwnDisk(
  setup: OwnDiskSetup | MemorySetup | EraseSetup,
  pageLock: KeptLock,
  options: DiskStart,
): Promise<OwnDisk> {
  for (;;) {
    const own = await withSecond(
      (limit) => tryStart(setup, pageLock, options, limit),
      options.startLimit,
    )
    if (own) return own
  }
}
/** Undefined when it has to be tried again, because this page had just lost its lock. */
async function tryStart(
  setup: OwnDiskSetup | MemorySetup | EraseSetup,
  pageLock: KeptLock,
  { tellStage = () => {}, onError = console.error, locks, ...options }: DiskStart,
  startLimit: StartLimit,
): Promise<OwnDisk | undefined> {
  const { changes } = pageLock
  const whenGone = (over: AbortSignal): Promise<void> =>
    whenReleased(locks ?? navigator.locks, lifeLock(setup.life), over)
  try {
    const { sources, makeWorker, signal, onGoAhead } = options
    const { disk: source } = sourcesOf(sources)
    const hooks = {
      source,
      makeWorker,
      tellStage,
      onError,
      signal,
      startLimit,
      whenGone,
      onGoAhead,
    }
    return await OwnDisk.start(setup, hooks)
  } catch (error) {
    if (error !== OTHER_LOCKS) throw error
    await excuse(pageLock, changes)
    return undefined
  }
}
