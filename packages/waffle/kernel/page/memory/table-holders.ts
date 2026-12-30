/**
 * The Workers that may have a system's tables, by the Web Locks that they hold as long as they live. Apart from the system: a browser
 * may never answer about a lock, and whoever waits for that answer keeps everything it refers to.
 */
import { type Locks, whenReleased } from "../../../store/disk/web-locks.ts"

export class TableHolders {
  /** For each lock the wait for its release that somebody has begun. */
  private readonly waits = new Map<string, Promise<void> | undefined>()

  constructor(private readonly locks: Locks) {}

  /** Whoever has this lock was sent the tables. */
  add(lockName: string): void {
    this.waits.set(lockName, undefined)
  }
  has(lockName: string): boolean {
    return this.waits.has(lockName)
  }
  /** Resolves when the lock is free. That is the proof for `allGone` too, also when it comes only after the end of the system. */
  whenGone(lockName: string): Promise<void> {
    const gone = whenReleased(this.locks, lockName)
    if (!this.waits.has(lockName)) return gone
    this.waits.set(lockName, gone)
    void gone.then(
      () => this.waits.delete(lockName),
      () => {},
    )
    return gone
  }
  /** Whether the browser says of each one that it is gone. It is asked again where an earlier wait has failed. */
  async allGone(): Promise<boolean> {
    const exits = Array.from(this.waits, ([lockName, wait]) => this.proof(lockName, wait))
    return (await Promise.allSettled(exits)).every(({ status }) => status === "fulfilled")
  }
  private proof(lockName: string, wait: Promise<void> | undefined): Promise<void> {
    const ask = (): Promise<void> => whenReleased(this.locks, lockName)
    return wait?.catch(ask) ?? ask()
  }
}
