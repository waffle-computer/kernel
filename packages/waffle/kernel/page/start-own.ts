/** Starts a page's own disk Worker, as often as it takes. */
import { lifeLock } from "../../store/disk/disk-watch.ts"
import { type KeptLock, type Locks, whenReleased } from "../../store/disk/web-locks.ts"
import type { EraseSetup, MemorySetup, OwnDiskSetup, TellStage } from "./disk-messages.ts"
import type { MakeWorker } from "./first-workers.ts"
import { unlessAborted } from "../late/aborts.ts"
import { excuse } from "./needs-reload.ts"
import { type DiskHooks, OTHER_LOCKS, OwnDisk } from "./own-disk.ts"
import { type StartLimit, withSecond } from "./start-limit.ts"

export interface DiskStart extends Pick<DiskHooks, "source" | "onSent" | "onGoAhead" | "counted"> {
  readonly makeWorker?: MakeWorker | undefined
  readonly startLimit?: StartLimit
  readonly tellStage?: TellStage
  readonly onError?: (error: unknown) => void
  readonly signal?: AbortSignal
  readonly locks?: Locks
  /** For somebody who has a request about the Worker's lock already. */
  readonly whenGone?: DiskHooks["whenGone"] | undefined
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
  const { signal } = options
  const ask = (over: AbortSignal): Promise<void> =>
    whenReleased(locks ?? navigator.locks, lifeLock(setup.life), over)
  try {
    const { source, makeWorker, onSent, onGoAhead, whenGone = ask } = options
    const hooks = {
      source,
      makeWorker,
      counted: options.counted,
      tellStage,
      onError,
      signal,
      startLimit,
      whenGone,
      onSent,
      onGoAhead,
    }
    return await OwnDisk.start(setup, hooks)
  } catch (error) {
    if (error !== OTHER_LOCKS) throw error
    // The Worker was ended before, so whoever gives this start up needs no answer about the page's own lock.
    await unlessAborted(excuse(pageLock, changes), signal)
    return undefined
  }
}
