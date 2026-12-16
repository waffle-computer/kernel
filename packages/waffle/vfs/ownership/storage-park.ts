import type { DiskfsDriver } from "../diskfs/engine.js"
import { ReattachVerdict, type OpfsExtentDisk } from "../diskfs/opfs-disk.js"
import { raceAbort } from "../diskfs/opfs-probe.js"
import { Errno, isVfsErrnoError, VfsErrnoError } from "../errno.js"
import { OwnerLossReason, VfsError, type OwnerLoss } from "../runtime-error.js"
import { VfsOwnerLostError } from "../transport/lane-layout.js"
import type { KernelWorkerMountConfig } from "../worker/protocol.js"

/** The workspace lock a volume holds now: a park lets it go, a reattach takes it again. */
export interface WorkspaceLockHold {
  release: (() => void) | undefined
}

/** What an OPFS mount keeps so it can let go of its storage and take it back. */
export interface ParkableStorage {
  readonly disk: OpfsExtentDisk
  readonly lock: WorkspaceLockHold
}

/** A mounted OPFS volume that can let go of its storage while the runtime keeps it mounted. */
export interface ParkableVolume extends ParkableStorage {
  readonly workspace: string
  readonly spec: KernelWorkerMountConfig
  readonly driver: DiskfsDriver
}

/** What the coordinator needs from its kernel. */
export interface StorageParkHost {
  /** Every mounted volume that can park, in mount order. */
  volumes(): readonly ParkableVolume[]
  /**
   * Take `volume`'s workspace lock again, only if it is free and the workspace is still
   * eligible (a catalog row still `ACTIVE`). Answers the lock's release.
   */
  relock(volume: ParkableVolume, signal: AbortSignal): Promise<(() => void) | undefined>
  /** Tell the page its runtime lost its workspaces. */
  lost(loss: OwnerLoss): void
  /** How long a park may take before it sends `DETACH`. */
  readonly budgetMs: number
  /** Aborted when shutdown begins. */
  readonly shutdown: AbortSignal
}

const PARK_CANCELLED = "Storage park cancelled"

/**
 * Lets a runtime's OPFS volumes go while its processes stay in memory, and takes them back.
 *
 * A park gives every volume one commit-chain turn that commits and closes its disk gate, all
 * within the budget; any failure or a reattach before then opens every gate again with nothing
 * lost. Past that point every volume sends `DETACH`, and only then are the workspace locks
 * released. A reattach takes each lock again and reopens each volume without writing; the
 * runtime resumes only when every volume's open-intent token is the one it detached with.
 * Otherwise held requests fail `OWNER_LOST` and the page hears why. Park and reattach run one
 * at a time.
 */
export class StoragePark {
  /** Volumes past `DETACH`, their requests held at closed gates, until a reattach or a loss. */
  private held: readonly ParkableVolume[] | undefined
  /** Aborts a park that has not sent `DETACH` yet. */
  private parking: AbortController | undefined
  /** The last request was a park: a park still queued behind a reattach does nothing. */
  private parkWanted = false
  private turn: Promise<unknown> = Promise.resolve()
  /** Shutdown began or the workspaces were lost: no park or reattach starts again. */
  private ended: Error | undefined

  constructor(private readonly host: StorageParkHost) {}

  get parked(): boolean {
    return this.held !== undefined
  }

  /** Park every volume, or none. Answers whether storage is parked now. */
  park(): Promise<boolean> {
    this.parkWanted = true
    return this.serialize(() => this.parkAll())
  }

  /** Take storage back, cancelling a park that has not sent `DETACH` yet. */
  reattach(): Promise<void> {
    this.parkWanted = false
    this.parking?.abort(new VfsErrnoError(Errno.ECANCELED, PARK_CANCELLED))
    return this.serialize(() => this.reattachAll())
  }

  /**
   * Shutdown: cancel a park before `DETACH` and fail every request held at a gate, and every
   * later one, with `ECANCELED`. The kernel's shutdown signal stops a reattach waiting on a lock,
   * and its handoff abort ends one waiting on a volume.
   */
  endWaits(): void {
    if (this.ended) return
    const ended = new VfsErrnoError(Errno.ECANCELED, "Storage stayed parked until shutdown")
    this.ended = ended
    this.parking?.abort(ended)
    for (const volume of this.held ?? []) volume.disk.failGate(ended)
  }

  private serialize<T>(step: () => Promise<T>): Promise<T> {
    const next = this.turn.then(step, step)
    this.turn = next.catch(() => {})
    return next
  }

  private async parkAll(): Promise<boolean> {
    if (this.ended) throw this.ended
    if (this.held) return true
    const volumes = this.host.volumes().filter((volume) => !volume.disk.closing)
    if (!this.parkWanted || volumes.length === 0) return false
    if (!(await this.closeGates(volumes))) return false
    this.held = volumes
    const detached = await Promise.allSettled(
      volumes.map((volume) => volume.disk.detach(!volume.driver.readOnlyDriver)),
    )
    const failure = detached.find((outcome) => outcome.status === "rejected")
    if (failure) {
      return this.lose(
        OwnerLossReason.Fault,
        `A workspace could not let go of its storage: ${String(failure.reason)}`,
      )
    }
    for (const volume of volumes) releaseLock(volume)
    return true
  }

  /**
   * Every volume's commit-chain turn closes its gate within the budget, or every gate opens again.
   * Answers whether all closed.
   */
  private async closeGates(volumes: readonly ParkableVolume[]): Promise<boolean> {
    const cancel = new AbortController()
    this.parking = cancel
    const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(this.host.budgetMs)])
    const turns = volumes.map((volume) =>
      raceAbort(
        volume.driver.park((gate) => volume.disk.closeGate(gate), signal),
        signal,
        PARK_CANCELLED,
      ).catch((error: unknown) => {
        cancel.abort(error)
        throw error
      }),
    )
    const outcomes = await Promise.allSettled(turns)
    if (this.parking === cancel) this.parking = undefined
    if (!signal.aborted && outcomes.every((outcome) => outcome.status === "fulfilled")) return true
    for (const volume of volumes) volume.disk.reopenGate()
    return false
  }

  private async reattachAll(): Promise<void> {
    if (this.ended) throw this.ended
    const volumes = this.held?.filter((volume) => !volume.disk.closing)
    if (!volumes) return
    for (const volume of volumes) {
      const verdict = await this.reattachOne(volume)
      if (verdict === ReattachVerdict.STORAGE_LOST) {
        await this.lose(
          OwnerLossReason.StorageLost,
          `Workspace ${volume.workspace} storage is gone`,
        )
      }
      if (verdict === ReattachVerdict.SUPERSEDED) {
        await this.lose(
          OwnerLossReason.Superseded,
          `Workspace ${volume.workspace} was opened by another owner while this page was parked`,
        )
      }
    }
    this.held = undefined
    for (const volume of volumes) volume.disk.reopenGate()
  }

  private async reattachOne(volume: ParkableVolume): Promise<ReattachVerdict> {
    let release: (() => void) | undefined
    try {
      release = await this.host.relock(volume, this.host.shutdown)
    } catch (error) {
      if (this.ended) throw this.ended
      if (!isSupersession(error)) {
        return this.lose(OwnerLossReason.Fault, `Workspace ${volume.workspace}: ${String(error)}`)
      }
      return ReattachVerdict.SUPERSEDED
    }
    volume.lock.release = release
    try {
      return await volume.disk.reattach()
    } catch (error) {
      if (this.ended) throw this.ended
      return this.lose(OwnerLossReason.Fault, `Workspace ${volume.workspace}: ${String(error)}`)
    }
  }

  /**
   * Fail every held request with the loss and refuse every later park; close every held volume
   * and let its lock go, so a successor finds both free; then tell the page, and throw.
   */
  private async lose(reason: OwnerLossReason, message: string): Promise<never> {
    const error = new VfsOwnerLostError(message)
    this.ended = error
    const held = this.held ?? []
    for (const volume of held) volume.disk.failGate(error)
    await Promise.allSettled(held.map((volume) => volume.disk.close()))
    for (const volume of held) releaseLock(volume)
    this.host.lost({ reason, message })
    throw error
  }
}

function releaseLock(volume: ParkableVolume): void {
  volume.lock.release?.()
  volume.lock.release = undefined
}

/** Another owner holds the workspace lock, or the catalog no longer publishes the workspace. */
function isSupersession(error: unknown): boolean {
  if (error instanceof VfsError) return error.code === "WORKSPACE_BUSY"
  return isVfsErrnoError(error) && error.errno === Errno.ENOENT
}
