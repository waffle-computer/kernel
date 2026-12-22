import type { DiskfsDriver } from "../diskfs/engine.js"
import { ReattachVerdict, type OpfsExtentDisk } from "../diskfs/opfs-disk.js"
import { raceAbort } from "../diskfs/opfs-probe.js"
import { StorageGate } from "../diskfs/storage-gate.js"
import { Errno, isVfsErrnoError, VfsErrnoError } from "../errno.js"
import { OwnerLossReason, VfsError, type OwnerLoss } from "../runtime-error.js"
import { VfsErrorCode } from "../shared/error-code.js"
import { VfsOwnerLostError } from "../shared/owner-lost.js"
import type { KernelWorkerMountConfig } from "../worker/protocol.js"

/** The workspace lock a volume holds now: a park lets it go, a reattach takes it again. */
export interface WorkspaceLockHold {
  release: (() => void) | undefined
}

/** What an OPFS mount keeps so it can let go of its storage and take it back. */
export interface ParkableStorage {
  readonly disk: OpfsExtentDisk
  readonly lock: WorkspaceLockHold
  /**
   * The volume's one close: once the page proved its I/O Worker, and with it every handle,
   * stopped, the lock goes. Later calls join the first.
   */
  readonly close: () => Promise<void>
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
   * Each diskfs mount under way, settled when it ends: parking before then would leave its volume
   * holding storage.
   */
  mounting(): ReadonlySet<Promise<void>>
  /**
   * Take `volume`'s workspace lock again, only if it is free, or a closed page's Worker lets it go
   * soon, and the workspace is still eligible (a catalog row still `ACTIVE`). Answers its release.
   */
  relock(volume: ParkableVolume, signal: AbortSignal): Promise<(() => void) | undefined>
  /** Tell the page its runtime lost its workspaces. */
  lost(loss: OwnerLoss): void
  /** How long one attempt may hold requests at closed gates before it opens them again. */
  readonly budgetMs: number
  /** Aborted when shutdown begins. */
  readonly shutdown: AbortSignal
}

const PARK_CANCELLED = "Storage park cancelled"

/** How long guests run at least between two attempts. */
const PARK_RETRY_MS = 250
/** The same while a volume's commits fail, as on full storage: each attempt writes it all again. */
const PARK_UNSAVED_RETRY_MS = 1_000
/** How often a park that waits for a commit checks that the storage is still there. */
const PARK_CHECK_MS = 1_000

/** How one attempt to hold every volume ended. */
const ParkAttempt = Object.freeze({
  /** Every gate is closed behind a commit. */
  HELD: "held",
  /** A volume was busy, or the attempt was cancelled. Nothing changed. */
  BUSY: "busy",
  /** There is no volume to park, or one that cannot commit until it is mounted again. */
  IMPOSSIBLE: "impossible",
} as const)
type ParkAttempt = (typeof ParkAttempt)[keyof typeof ParkAttempt]

/**
 * Lets a runtime's OPFS volumes go while its processes stay in memory, and takes them back.
 *
 * A park tries until it succeeds, a reattach or shutdown cancels it, or no attempt can succeed.
 * Each attempt waits for mounts under way and then gives every volume one commit-chain turn that
 * commits and closes its disk gate. Requests wait at a closed gate, so that step has a budget, and
 * running out opens every gate again with nothing lost. Between attempts guests run and the
 * volumes commit with no gate closed, however long that takes. Past the closed gates every
 * volume sends `DETACH`, and only then are the workspace locks released. A volume unmounted from
 * there on leaves through its own close, and the others carry on. A reattach takes each
 * lock again and reopens each volume without writing; the runtime resumes only when every
 * volume's open-intent token is the one it detached with. Otherwise held requests fail
 * `OWNER_LOST` and the page hears why. Park and reattach run one at a time.
 */
export class StoragePark {
  /** Volumes past `DETACH`, their requests held at closed gates, until a reattach or a loss. */
  private held: readonly ParkableVolume[] | undefined
  /** Aborts a park that has not sent `DETACH` yet, and a later one's wait for an unmount. */
  private parking: AbortController | undefined
  /** The last request was a park: a park still queued behind a reattach does nothing. */
  private parkWanted = false
  private turn: Promise<unknown> = Promise.resolve()
  /** Shutdown began or the workspaces were lost: no park or reattach starts again. */
  private ended: Error | undefined
  /** New diskfs mounts wait here from the start of a park until storage is back. */
  private readonly mounts = new StorageGate()

  constructor(private readonly host: StorageParkHost) {}

  get parked(): boolean {
    return this.held !== undefined
  }

  /**
   * Park every volume, or none, trying again for as long as nothing cancels it. Answers whether
   * storage is parked now.
   */
  park(): Promise<boolean> {
    this.parkWanted = true
    return this.serialize(() => this.parkAll())
  }

  /**
   * A diskfs mount waits while storage is parked or parking, and leaves once it is back. Shutdown
   * fails it with `ECANCELED`, and a loss with `OWNER_LOST`.
   */
  admitMount(): Promise<void> {
    return this.mounts.pass(() => Promise.resolve())
  }

  /** Take storage back, cancelling a park that has not sent `DETACH` yet. */
  reattach(): Promise<void> {
    this.parkWanted = false
    this.parking?.abort(new VfsErrnoError(Errno.ECANCELED, PARK_CANCELLED))
    return this.serialize(() => this.reattachAll())
  }

  /**
   * Shutdown: cancel a park before `DETACH` and fail every request held at a gate, and every
   * later one, with `ECANCELED`. A parked volume keeps what its park committed: its driver drops
   * work since then, so disposal has nothing to flush. The kernel's shutdown signal stops a
   * reattach waiting on a lock, and its handoff abort ends one waiting on a volume. A reattach
   * that answers later neither resumes nor reports a loss: its volumes stay parked.
   */
  endWaits(): void {
    if (this.ended) return
    const ended = new VfsErrnoError(Errno.ECANCELED, "Storage stayed parked until shutdown")
    this.ended = ended
    this.parking?.abort(ended)
    this.mounts.fail(ended)
    this.letGo(this.held ?? [], ended)
  }

  private serialize<T>(step: () => Promise<T>): Promise<T> {
    const next = this.turn.then(step, step)
    this.turn = next.catch(() => {})
    return next
  }

  private async parkAll(): Promise<boolean> {
    if (this.ended) throw this.ended
    if (this.held) return true
    if (!this.parkWanted) return false
    const cancel = new AbortController()
    this.parking = cancel
    try {
      await this.holdVolumes(cancel.signal)
      if (!this.held) return false
      return await this.detachHeld(this.held, cancel.signal)
    } finally {
      this.parking = undefined
    }
  }

  private async detachHeld(
    volumes: readonly ParkableVolume[],
    cancelled: AbortSignal,
  ): Promise<boolean> {
    const detached = await Promise.allSettled(
      volumes.map((volume) => detachVolume(volume, cancelled)),
    )
    const failure = detached.find((outcome) => outcome.status === "rejected")
    // Shutdown already failed the gates; its own close retires the volumes.
    if (failure && this.ended) throw this.ended
    if (failure) {
      return this.lose({
        reason: OwnerLossReason.Fault,
        message: `A workspace could not let go of its storage: ${String(failure.reason)}`,
      })
    }
    // A volume that left unmounted may still have open handles: its own close frees its lock.
    for (const outcome of detached) {
      if (outcome.status === "fulfilled" && outcome.value) releaseLock(outcome.value)
    }
    return true
  }

  /** Try to hold every volume until an attempt does, a cancel ends them, or none can. */
  private async holdVolumes(cancelled: AbortSignal): Promise<void> {
    while ((await this.attemptHold(cancelled)) === ParkAttempt.BUSY) {
      await this.letGuestsRun(cancelled)
      if (cancelled.aborted) return
    }
  }

  private async attemptHold(cancelled: AbortSignal): Promise<ParkAttempt> {
    await whenSettled(Array.from(this.host.mounting()), cancelled)
    const volumes = this.parkable()
    if (volumes.length === 0) return ParkAttempt.IMPOSSIBLE
    if (volumes.some((volume) => volume.driver.isFaulted)) return ParkAttempt.IMPOSSIBLE
    if (cancelled.aborted || this.host.mounting().size > 0) return ParkAttempt.BUSY
    void this.mounts.close()
    if (await this.closeGates(volumes, cancelled)) {
      this.held = volumes
      return ParkAttempt.HELD
    }
    this.mounts.open()
    return ParkAttempt.BUSY
  }

  /**
   * Between two attempts: leave guests a moment, then wait for work under way and commit with no
   * gate closed, however long that takes. The next attempt has only what they wrote since.
   */
  private async letGuestsRun(cancelled: AbortSignal): Promise<void> {
    const unsaved = this.parkable().some((volume) => volume.driver.awaitsRetry)
    const delay = unsaved ? PARK_UNSAVED_RETRY_MS : PARK_RETRY_MS
    await pause(delay, cancelled)
    if (cancelled.aborted) return
    // Firefox cannot finish clearing the site while a volume waits for a file. A check ends that.
    const check = () => {
      for (const { disk } of this.parkable()) void disk.check().catch(() => {})
    }
    check()
    const checks = setInterval(check, PARK_CHECK_MS)
    try {
      await whenSettled(
        this.parkable().map((volume) => volume.driver.sync(0n)),
        cancelled,
      )
    } finally {
      clearInterval(checks)
    }
  }

  private parkable(): readonly ParkableVolume[] {
    return this.host.volumes().filter((volume) => !volume.disk.closing)
  }

  /**
   * Every volume's commit-chain turn closes its gate within the budget, or every gate opens again.
   * Answers whether all closed.
   */
  private async closeGates(
    volumes: readonly ParkableVolume[],
    cancelled: AbortSignal,
  ): Promise<boolean> {
    const failed = new AbortController()
    const signal = AbortSignal.any([
      cancelled,
      failed.signal,
      AbortSignal.timeout(this.host.budgetMs),
    ])
    const turns = volumes.map((volume) =>
      raceAbort(
        volume.driver.park((gate) => volume.disk.closeGate(gate), signal),
        signal,
        PARK_CANCELLED,
      ).catch((error: unknown) => {
        failed.abort(error)
        throw error
      }),
    )
    const outcomes = await Promise.allSettled(turns)
    // Shutdown that began meanwhile finds the volumes attached and flushes them itself.
    const closed = outcomes.every((outcome) => outcome.status === "fulfilled")
    if (closed && !signal.aborted && !this.ended) return true
    for (const volume of volumes) volume.disk.reopenGate()
    return false
  }

  private async reattachAll(): Promise<void> {
    if (this.ended) throw this.ended
    const volumes = this.held
    if (!volumes) return
    for (const volume of volumes) {
      // Unmounted while parked, or while the volumes before it came back.
      if (volume.disk.closing) continue
      const loss = await this.reattachOne(volume)
      // Shutdown that began meanwhile owns the outcome: the volumes stay parked for its close.
      if (this.ended) throw this.ended
      if (loss && !isUnmounted(volume)) await this.lose(loss)
    }
    this.held = undefined
    for (const volume of volumes) volume.disk.reopenGate()
    this.mounts.open()
  }

  /** Take one volume's lock and storage back. Answers why it cannot resume, if it cannot. */
  private async reattachOne(volume: ParkableVolume): Promise<OwnerLoss | undefined> {
    let release: (() => void) | undefined
    try {
      release = await this.host.relock(volume, this.host.shutdown)
    } catch (error) {
      return isSupersession(error) ? supersededLoss(volume) : faultLoss(volume, error)
    }
    // Its close may have let go of the lock already, so nothing else would free this one. `OPEN`
    // has not been sent, so the volume has no handle open.
    if (volume.disk.closing) {
      release?.()
      return undefined
    }
    volume.lock.release = release
    // Shutdown's close lets the lock go again.
    if (this.ended) return undefined
    try {
      return verdictLoss(volume, await volume.disk.reattach())
    } catch (error) {
      return faultLoss(volume, error)
    }
  }

  /**
   * Fail every held request with the loss and refuse every later park. Close every held volume
   * through its one close, so its lock goes only once its I/O Worker is done with the files and a
   * successor finds both free; then tell the page, and throw.
   */
  private async lose(loss: OwnerLoss): Promise<never> {
    const error = new VfsOwnerLostError(loss.message)
    this.ended = error
    const held = this.held ?? []
    this.mounts.fail(error)
    this.letGo(held, error)
    await Promise.allSettled(held.map((volume) => volume.close()))
    this.host.lost(loss)
    throw error
  }

  /**
   * The held volumes never take their storage back: fail their gates with `error`, and let each
   * driver drop what it has not committed, as a crash after the park would.
   */
  private letGo(volumes: readonly ParkableVolume[], error: Error): void {
    for (const volume of volumes) {
      volume.disk.failGate(error)
      volume.driver.relinquish()
    }
  }
}

/** Resolves after `delayMs`, or as soon as `cancelled` aborts, leaving no timer behind. */
function pause(delayMs: number, cancelled: AbortSignal): Promise<void> {
  if (cancelled.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const end = () => {
      clearTimeout(timer)
      cancelled.removeEventListener("abort", end)
      resolve()
    }
    const timer = setTimeout(end, delayMs)
    cancelled.addEventListener("abort", end)
  })
}

/** Wait until every one of `pending` fulfills or rejects, or `cancelled` aborts. */
async function whenSettled(
  pending: readonly Promise<unknown>[],
  cancelled: AbortSignal,
): Promise<void> {
  await Promise.allSettled(pending.map((one) => raceAbort(one, cancelled, PARK_CANCELLED)))
}

/**
 * Whether a request of `volume` failed because it was unmounted, which a park or a reattach under
 * way does not wait for: it needs no storage back, and its own close ends its handles and then its
 * lock. Its I/O Worker may fail while it closes, and that costs the others nothing. A volume that
 * closed because its storage is gone was still mounted, and is a loss.
 */
function isUnmounted({ disk }: ParkableVolume): boolean {
  return disk.closing && !(disk.loss instanceof VfsOwnerLostError)
}

/**
 * Send `DETACH` and answer the volume, now without an open handle. One unmounted meanwhile is done
 * once its own close is, or once `cancelled` aborts: that close may not end before disposal. It
 * answers nothing, as its handles may still be open.
 */
async function detachVolume(
  volume: ParkableVolume,
  cancelled: AbortSignal,
): Promise<ParkableVolume | undefined> {
  try {
    await volume.disk.detach(!volume.driver.readOnlyDriver)
    return volume
  } catch (error) {
    if (!isUnmounted(volume)) throw error
    // The unmount reports a close that fails.
    await whenSettled([volume.close()], cancelled)
    return undefined
  }
}

function verdictLoss(volume: ParkableVolume, verdict: ReattachVerdict): OwnerLoss | undefined {
  if (verdict === ReattachVerdict.SUPERSEDED) return supersededLoss(volume)
  if (verdict === ReattachVerdict.RESUMED) return undefined
  return {
    reason: OwnerLossReason.StorageLost,
    message: `Workspace ${volume.workspace} storage is gone`,
  }
}

function supersededLoss({ workspace }: ParkableVolume): OwnerLoss {
  return {
    reason: OwnerLossReason.Superseded,
    message: `Workspace ${workspace} was opened by another owner while this page was parked`,
  }
}

function faultLoss({ workspace }: ParkableVolume, error: unknown): OwnerLoss {
  return { reason: OwnerLossReason.Fault, message: `Workspace ${workspace}: ${String(error)}` }
}

function releaseLock(volume: ParkableVolume): void {
  volume.lock.release?.()
  volume.lock.release = undefined
}

/** Another owner holds the workspace lock, or the catalog no longer publishes the workspace. */
function isSupersession(error: unknown): boolean {
  if (error instanceof VfsError) return error.code === VfsErrorCode.WorkspaceBusy
  return isVfsErrnoError(error) && error.errno === Errno.ENOENT
}
