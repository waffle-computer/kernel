/** Starts a page's own disk Worker, as often as it takes. */
import { lifeLock } from "../../store/disk/disk-watch.ts"
import { isTaken, type Locks, whenReleased } from "../../store/disk/web-locks.ts"
import type { EraseSetup, MemorySetup, OwnDiskSetup, TellStage } from "./disk-messages.ts"
import type { MakeWorker } from "./first-workers.ts"
import { type DiskHooks, OwnDisk } from "./own-disk.ts"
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
export function startOwnDisk(
  setup: OwnDiskSetup | MemorySetup | EraseSetup,
  {
    source,
    makeWorker,
    counted,
    signal,
    onSent,
    onGoAhead,
    tellStage = () => {},
    onError = console.error,
    locks = navigator.locks,
    startLimit,
    whenGone = (over) => whenReleased(locks, lifeLock(setup.life), over),
  }: DiskStart,
): Promise<OwnDisk> {
  const hooks = {
    source,
    makeWorker,
    counted,
    tellStage,
    onError,
    signal,
    isSeen: (lockName: string) => isTaken(locks, lockName),
    whenGone,
    onSent,
    onGoAhead,
  }
  return withSecond((limit) => OwnDisk.start(setup, { ...hooks, startLimit: limit }), startLimit)
}
