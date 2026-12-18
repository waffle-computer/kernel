/**
 * The leader liveness lock of one leadership: held exclusively while the leader wants it, so
 * followers waiting on it in shared mode learn when the leader page is gone. See ADR 013.
 */
import { workspaceLockName } from "../diskfs/workspace-lock.js"
import { Errno, VfsErrnoError } from "../errno.js"
import { leaderLockName } from "./presence-protocol.js"

/** First wait before asking again for a lock the browser refused; it doubles on each refusal. */
export const LIVENESS_RETRY_MS = 50
/** Refusals in a row after which the leader gives up. */
const LIVENESS_REFUSALS = 6

const REFUSED = "The browser kept refusing the leader liveness lock"
const RELEASED = "The leader let go of its liveness lock"

/** What the leader hears from its liveness lock. */
export interface LivenessEvents {
  /** The lock is held. Also after a dropped lock was taken back. */
  granted(): void
  /** The lock cannot be had: an error other than the browser's `AbortError`, or too many of those. */
  failed(error: unknown): void
}

/** A held page lock. `lost` settles only if the browser drops it, as WebKit does on suspension. */
export interface HeldLock {
  release(): void
  readonly lost: Promise<void>
}

/**
 * Hold `name` in `mode` once granted. Rejects if the request is refused, aborted or dropped
 * before the grant.
 */
export function holdLock(
  locks: Pick<LockManager, "request">,
  name: string,
  mode: LockMode,
  signal?: AbortSignal,
): Promise<HeldLock> {
  const released = Promise.withResolvers<void>()
  const granted = Promise.withResolvers<HeldLock>()
  const lost = Promise.withResolvers<void>()
  let held = false
  const options: LockOptions = signal ? { mode, signal } : { mode }
  locks
    .request(name, options, () => {
      held = true
      granted.resolve({ release: () => released.resolve(), lost: lost.promise })
      return released.promise
    })
    .then(undefined, (error: unknown) => {
      if (held) lost.resolve()
      else granted.reject(error)
    })
  return granted.promise
}

/**
 * Whether `name` could be held in `mode` right now. It takes the lock for a moment if so, and
 * never waits in line.
 */
export function lockFree(
  locks: Pick<LockManager, "request">,
  name: string,
  mode: LockMode,
): Promise<boolean> {
  return locks.request(name, { mode, ifAvailable: true }, (lock) => lock !== null)
}

/**
 * Whether no page runs `workspace`: no runtime holds its storage and no leader its liveness lock.
 * `false` when the browser refuses to answer. The answer may be stale once it arrives, so it
 * only decides when to start, never who owns the storage. A shared hold of the liveness lock is
 * a follower that has just learned its leader is gone, not a leader.
 */
export async function nobodyRuns(
  locks: Pick<LockManager, "query">,
  workspace: string,
): Promise<boolean> {
  const names: readonly (string | undefined)[] = [
    workspaceLockName(workspace),
    leaderLockName(workspace),
  ]
  try {
    const { held = [] } = await locks.query()
    return !held.some((lock) => lock.mode === "exclusive" && names.includes(lock.name))
  } catch {
    return false
  }
}

export const isAbortError = (error: unknown): boolean =>
  error instanceof DOMException && error.name === "AbortError"

/**
 * One leadership's hold on the liveness lock. `take()` asks until it is held, `release()` lets go
 * and withdraws any request or retry. WebKit drops a suspended page's locks; a dropped lock is
 * taken back while still wanted. A browser `AbortError` before the grant is retried after a
 * doubling delay, at most `LIVENESS_REFUSALS` times in a row; then `failed` hears `EIO`.
 */
export class LeaderLiveness {
  private wanted = false
  private held: HeldLock | undefined
  private request: AbortController | undefined
  private retry: ReturnType<typeof setTimeout> | undefined
  private refusals = 0

  constructor(
    private readonly locks: Pick<LockManager, "request">,
    private readonly name: string,
    private readonly retryMs: number,
    private readonly events: LivenessEvents,
  ) {}

  /** The lock is held now. */
  get holds(): boolean {
    return this.held !== undefined
  }

  take(): void {
    this.wanted = true
    this.ask()
  }

  release(): void {
    this.wanted = false
    this.refusals = 0
    clearTimeout(this.retry)
    this.retry = undefined
    this.request?.abort(new VfsErrnoError(Errno.ECANCELED, RELEASED))
    this.request = undefined
    this.held?.release()
    this.held = undefined
  }

  private ask(): void {
    if (!this.wanted || this.held || this.request || this.retry) return
    const request = new AbortController()
    this.request = request
    holdLock(this.locks, this.name, "exclusive", request.signal).then(
      (held) => this.granted(request, held),
      (error: unknown) => this.refused(request, error),
    )
  }

  private granted(request: AbortController, held: HeldLock): void {
    if (this.request === request) this.request = undefined
    if (request.signal.aborted || !this.wanted) {
      held.release()
      return
    }
    this.held = held
    this.refusals = 0
    void held.lost.then(() => this.dropped(held))
    this.events.granted()
  }

  private refused(request: AbortController, error: unknown): void {
    if (this.request === request) this.request = undefined
    if (request.signal.aborted || !this.wanted) return
    if (!isAbortError(error)) {
      this.events.failed(error)
      return
    }
    if (this.refusals >= LIVENESS_REFUSALS) {
      this.events.failed(new VfsErrnoError(Errno.EIO, REFUSED))
      return
    }
    const delay = this.retryMs * 2 ** this.refusals
    this.refusals++
    this.retry = setTimeout(() => {
      this.retry = undefined
      this.ask()
    }, delay)
  }

  /** The browser dropped the held lock: ask again while it is still wanted. */
  private dropped(held: HeldLock): void {
    if (this.held !== held) return
    this.held = undefined
    this.ask()
  }
}
