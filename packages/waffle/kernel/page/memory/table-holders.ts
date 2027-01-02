/**
 * The Workers that may have a system's tables, by the Web Locks that they hold as long as they live. Apart from the system: a browser
 * may never answer about a lock, and whoever waits for that answer keeps everything it refers to.
 *
 * For each of them there is at most one request that can prove its end. It is made here and stays here, and no signal reaches it. Another
 * one takes its place only when it has failed. Everybody else gets a view of it, and can stop looking without ending it.
 */
import { type Locks, whenReleased } from "../../../store/disk/web-locks.ts"
import { unlessAborted } from "../../late/aborts.ts"

interface Holder {
  /**
   * Whether a request that is made from now on proves its end: it has said something, and has had its lock from before that, or it was
   * told to end. Until then it can take its lock at any time, also just after a request has found that free.
   */
  isProvable: boolean
  /** The page has told it to end. */
  isEnded: boolean
  /** Under way, or granted. */
  request: Promise<void> | undefined
  readonly provable: PromiseWithResolvers<void>
}

export class TableHolders {
  private readonly holders = new Map<string, Holder>()

  constructor(private readonly locks: Locks) {}

  /** Whoever will have this lock was sent the tables. */
  add(lockName: string): void {
    const provable = Promise.withResolvers<void>()
    this.holders.set(lockName, { isProvable: false, isEnded: false, request: undefined, provable })
  }
  joined(lockName: string): void {
    const holder = this.holders.get(lockName)
    if (holder) makeProvable(holder)
  }
  /** The page has told it to end. */
  ended(lockName: string): void {
    const holder = this.holders.get(lockName)
    if (!holder) return
    makeProvable(holder)
    holder.isEnded = true
    const request = this.requestFor(lockName, holder)
    void request.then(() => this.forget(lockName, holder)).catch(() => {})
  }
  /**
   * Resolves when the lock is free, or rejects when the browser refuses to say that twice, or at `over`. For one that isn't provable yet
   * that only tells that nobody has the lock now.
   */
  whenGone(lockName: string, over: AbortSignal): Promise<void> {
    const holder = this.holders.get(lockName)
    if (!holder) return whenReleased(this.locks, lockName, over)
    return unlessAborted(this.look(lockName, holder), over)
  }
  /** Whether the browser says of each one that it is gone. */
  async allGone(): Promise<boolean> {
    const exits = Array.from(this.holders, async ([lockName, holder]) => {
      await holder.provable.promise
      await this.look(lockName, holder)
    })
    return (await Promise.allSettled(exits)).every(({ status }) => status === "fulfilled")
  }
  private async look(lockName: string, holder: Holder): Promise<void> {
    try {
      await this.requestFor(lockName, holder)
    } catch {
      await this.requestFor(lockName, holder)
    }
  }
  /** The one that is there, or a new one. */
  private requestFor(lockName: string, holder: Holder): Promise<void> {
    if (holder.request) return holder.request
    const request = whenReleased(this.locks, lockName)
    holder.request = request
    const failed = (): void => {
      if (holder.request === request) holder.request = undefined
    }
    const granted = (): void => {
      if (holder.request === request) this.forget(lockName, holder)
    }
    void request.then(granted, failed)
    return request
  }
  private forget(lockName: string, holder: Holder): void {
    // One that ended by itself stays until its burial has looked. Another one may have come under the same name.
    if (holder.isEnded && this.holders.get(lockName) === holder) this.holders.delete(lockName)
  }
}
/** What was asked before proves nothing, however late the answer comes. */
function makeProvable(holder: Holder): void {
  if (holder.isProvable) return
  holder.isProvable = true
  holder.request = undefined
  holder.provable.resolve()
}
