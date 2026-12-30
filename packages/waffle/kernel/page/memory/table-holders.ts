/**
 * The Workers that may have a system's tables, by the Web Locks that they hold as long as they live. Apart from the system: a browser
 * may never answer about a lock, and whoever waits for that answer keeps everything it refers to.
 */
import { type Locks, whenReleased } from "../../../store/disk/web-locks.ts"

interface Holder {
  /** It has said something, so it has had its lock from then on. */
  hasJoined: boolean
  /** The last wait for its lock that can prove its end. */
  wait: Promise<void> | undefined
  /** Resolves once a free lock proves its end: it has joined, or was told to end. */
  readonly provable: PromiseWithResolvers<void>
}

export class TableHolders {
  private readonly holders = new Map<string, Holder>()

  constructor(private readonly locks: Locks) {}

  /**
   * Whoever will have this lock was sent the tables. Until it joins, it can take the lock at any time. So a free lock proves nothing
   * before its end was asked for.
   */
  add(lockName: string): void {
    const provable = Promise.withResolvers<void>()
    this.holders.set(lockName, { hasJoined: false, wait: undefined, provable })
  }
  joined(lockName: string): void {
    const holder = this.holders.get(lockName)
    if (!holder) return
    holder.hasJoined = true
    holder.provable.resolve()
  }
  /** The page has told it to end. */
  ended(lockName: string): void {
    const holder = this.holders.get(lockName)
    if (!holder || holder.hasJoined || holder.wait) return
    this.settles(lockName, holder, this.ask(lockName))
    holder.provable.resolve()
  }
  /** Resolves when one that goes on has ended by itself. `signal` ends the wait, and that proves nothing. */
  watch(lockName: string, signal: AbortSignal): Promise<void> {
    const gone = whenReleased(this.locks, lockName, signal)
    const holder = this.holders.get(lockName)
    // The proof stays even when nobody buries this Worker any more.
    if (holder) holder.wait = gone
    return gone
  }
  /** Resolves when the lock is free. For one that has joined, a wait that is there already goes on, and is asked again only where it fails. */
  whenGone(lockName: string): Promise<void> {
    const holder = this.holders.get(lockName)
    if (!holder?.hasJoined) return this.ask(lockName)
    const gone = this.proof(lockName, holder)
    this.settles(lockName, holder, gone)
    return gone
  }
  /** Whether the browser says of each one that it is gone. */
  async allGone(): Promise<boolean> {
    const exits = Array.from(this.holders, async ([lockName, holder]) => {
      await holder.provable.promise
      await this.proof(lockName, holder)
    })
    return (await Promise.allSettled(exits)).every(({ status }) => status === "fulfilled")
  }
  private ask(lockName: string): Promise<void> {
    return whenReleased(this.locks, lockName)
  }
  private proof(lockName: string, { wait }: Holder): Promise<void> {
    return wait?.catch(() => this.ask(lockName)) ?? this.ask(lockName)
  }
  /** Nobody asks for this proof again. */
  private settles(lockName: string, holder: Holder, gone: Promise<void>): void {
    holder.wait = gone
    const forget = (): void => {
      // Another one may have come under the same name.
      if (this.holders.get(lockName) === holder) this.holders.delete(lockName)
    }
    void gone.then(forget, () => {})
  }
}
