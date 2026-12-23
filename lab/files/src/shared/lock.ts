import { Head, LOCK_OWNER, LOCK_WAITERS } from "./layout.ts"
import { sleep } from "./sleep.ts"

const SPINS = 200
/** Longer than it takes to wake up, which is up to 50 microseconds. */
const ASIDE_SPINS = 2000
/** A sleeper looks again this often, in case the holder was ended before it could wake anyone. */
const PARK_MS = 50
const pause: () => void = (Atomics as unknown as { pause?: () => void }).pause ?? (() => {})

/** Only tests set this: `bunfig.toml` for Bun, `checked.ts` for browsers. Without it there are none of these looks, whoever builds this. */
declare const LOCK_CHECKS: boolean | undefined
const isChecked = typeof LOCK_CHECKS !== "undefined" && LOCK_CHECKS

/** A page found the lock taken, and may not wait for it. It has changed nothing yet, so it can do all of it again later. */
export class LockTaken extends Error {}
/** Every message of the next one begins so. A test in a browser gets no more than the message. */
export const LOCK_MISUSED = "lock misused"
/** Somebody has changed the tables without the lock, or a page has kept it. Only test builds look for it. */
export class LockMisused extends Error {}

/** Work under the lock. It is over when it returns, so it can't be a promise: the lock would be given back before the work is done. */
export type UnderLock<T> = () => Settled<T>
export type Settled<T> = T extends PromiseLike<unknown> ? never : T

/**
 * One lock for every change to the shared memory, held for about a microsecond. Its word is the holder's number, so
 * whoever learns that a Worker is gone can tell whether it held the lock, and `LOCK_WAITERS` when somebody may be
 * asleep on it. Taking it is one compare-and-swap and giving it back one exchange.
 */
export class SharedLock {
  spins = 0
  parks = 0
  /** A page never waits here, neither asleep nor in a loop. What it does without the lock in hand can throw `LockTaken`. */
  mayPark = true
  constructor(
    /** The store's words, so that `Head` counts from their start. */
    private readonly words: Int32Array,
    readonly owner: number,
  ) {}

  /** Runs each time the lock was given back, to do what others left to whoever has it next. It must cost nothing when there is nothing. */
  onDropped: (() => void) | undefined

  /** What a Worker does that was told to stop. It holds nothing any more. */
  onRetired: () => never = () => {
    for (;;) sleep(this.words, Head.RETIRED + this.owner, 1)
  }

  /** True when this Worker still had it: an earlier call threw, as with a full stack, and left a change open. */
  take(): boolean {
    const before = Atomics.compareExchange(this.words, Head.LOCK, 0, this.owner)
    if (before !== 0) {
      if ((before & LOCK_OWNER) === this.owner) return true
      this.win()
    }
    if (this.words[Head.RETIRED + this.owner] !== 0) this.leave()
    if (isChecked) this.watchPage()
    return false
  }

  /** Takes the lock if it is free this moment. Never waits, so a page may use it at any time. */
  tryTake(): boolean {
    if (Atomics.compareExchange(this.words, Head.LOCK, 0, this.owner) !== 0) return false
    if (isChecked) this.watchPage()
    if (this.words[Head.RETIRED + this.owner] === 0) return true
    this.releaseFor(this.owner)
    return false
  }

  /** This Worker is being stopped. Whoever stops it holds the lock while saying so, so nothing is half done. */
  private leave(): never {
    this.releaseFor(this.owner)
    this.onRetired()
  }

  /**
   * Free the lock if `number` holds it, which was told to stop: it took it after it was marked, so it changed
   * nothing. It may be ended in that moment, so its killer calls this too, until it is gone.
   */
  releaseFor(number: number): boolean {
    const w = this.words
    for (;;) {
      const seen = Atomics.load(w, Head.LOCK)
      // Somebody may have taken the lock over already.
      if ((seen & LOCK_OWNER) !== number) return false
      // It fails when somebody has just noted in the same word that they wait. The lock is still this Worker's then.
      if (Atomics.compareExchange(w, Head.LOCK, seen, 0) === seen) break
    }
    Atomics.notify(w, Head.LOCK, 1)
    return true
  }

  get holder(): number {
    return Atomics.load(this.words, Head.LOCK) & LOCK_OWNER
  }
  held(): boolean {
    return this.holder === this.owner
  }

  /** Whoever ends a change must still have the lock. Otherwise the change was made beside somebody else's. */
  mustHold(): void {
    if (isChecked && !this.held()) this.onMisused(`${this.owner} gives the lock back, and ${this.holder} has it`)
  }
  /** A page has given the lock back before anything else runs there. This comes right after the code that took it. */
  private watchPage(): void {
    if (this.mayPark || this.isWatched) return
    this.isWatched = true
    queueMicrotask(() => {
      this.isWatched = false
      if (this.held()) this.onMisused("the page still has the lock at the end of a turn")
    })
  }
  private isWatched = false
  onMisused = (what: string): void => {
    throw new LockMisused(`${LOCK_MISUSED}: ${what}`)
  }

  private win(): void {
    const w = this.words
    for (let i = 0; i < SPINS; i++) {
      pause()
      if (Atomics.load(w, Head.LOCK) === 0 && Atomics.compareExchange(w, Head.LOCK, 0, this.owner) === 0) return
    }
    this.spins++
    if (!this.mayPark) {
      this.noteWaiter()
      throw new LockTaken(`the lock is with ${this.holder}`)
    }
    while (!this.tryAsWaiter()) this.park()
  }

  /** Others may be asleep too, and only one of them was woken: the bit says so to whoever gives the lock back next. */
  private tryAsWaiter(): boolean {
    const w = this.words
    const seen = Atomics.load(w, Head.LOCK)
    // A Worker that is being stopped can win the lock once more and be gone before it gives it back. It changes
    // nothing after its mark was set, so the lock can be taken from it at any time.
    if (seen !== 0 && Atomics.load(w, Head.RETIRED + (seen & LOCK_OWNER)) === 0) return false
    return Atomics.compareExchange(w, Head.LOCK, seen, this.owner | LOCK_WAITERS) === seen
  }

  /** Tell the holder that somebody waits, so that it steps aside between two steps. Answers the word, or 0 when it has just changed. */
  private noteWaiter(): number {
    const w = this.words
    const seen = Atomics.load(w, Head.LOCK)
    if (seen === 0) return 0
    const marked = seen | LOCK_WAITERS
    if (marked !== seen && Atomics.compareExchange(w, Head.LOCK, seen, marked) !== seen) return 0
    return marked
  }

  private park(): void {
    const w = this.words
    const marked = this.noteWaiter()
    if (marked === 0) return
    this.parks++
    sleep(w, Head.LOCK, marked, PARK_MS)
    if (w[Head.RETIRED + this.owner] !== 0) this.onRetired()
  }

  /**
   * For a page, which may not wait: runs `change` as soon as the lock is free, in the same step. Nobody gets the lock through
   * a promise. Whoever waits for one goes on later, and by then another call of the page may have used the lock and given it back.
   * `change` gives the lock back. Undefined when it did not run: after `limitMs`, or once it `isPointless` to go on.
   */
  whenTaken<T>(change: UnderLock<T>): Promise<T>
  whenTaken<T>(change: UnderLock<T>, limitMs?: number, isPointless?: () => boolean): Promise<T | undefined>
  async whenTaken<T>(change: UnderLock<T>, limitMs = Infinity, isPointless = (): boolean => false): Promise<T | undefined> {
    const end = performance.now() + limitMs
    while (!this.tryAsWaiter()) {
      if (performance.now() > end || isPointless()) return undefined
      this.noteWaiter()
      await new Promise((resolve) => setTimeout(resolve))
      // This is a new turn. If the lock is still ours, an earlier change threw and could not be undone. `change` finds that out like any other.
      if (this.held()) break
    }
    if (isChecked) this.watchPage()
    return change()
  }
  /** `gone` is proven stopped and held the lock. Its half-made change comes with it. */
  takeOver(): void {
    Atomics.store(this.words, Head.LOCK, this.owner | LOCK_WAITERS)
  }

  drop(): void {
    this.mustHold()
    this.hadWaiters = (Atomics.exchange(this.words, Head.LOCK, 0) & LOCK_WAITERS) !== 0
    if (this.hadWaiters) Atomics.notify(this.words, Head.LOCK, 1)
    this.onDropped?.()
  }
  private hadWaiters = false
  /**
   * After `drop`, for work that takes the lock again and again: wait until somebody else has it, if anybody slept.
   * Waking up takes much longer than taking a lock, so without this the one who works would win every time.
   */
  stepAside(): void {
    if (!this.hadWaiters) return
    for (let i = 0; i < ASIDE_SPINS && Atomics.load(this.words, Head.LOCK) === 0; i++) pause()
  }
  wakeAll(): void {
    Atomics.notify(this.words, Head.LOCK)
  }

  /** Worker `number` may change nothing from now on. Say so while holding the lock. */
  retire(number: number): void {
    Atomics.store(this.words, Head.RETIRED + number, 1)
  }
  /** Its number can be used again. */
  admit(number: number): void {
    Atomics.store(this.words, Head.RETIRED + number, 0)
  }
}
