import { Head, LOCK_OWNER, LOCK_WAITERS } from "./layout.ts"
import { sleep } from "./sleep.ts"

const SPINS = 200
/** Longer than it takes to wake up, which is up to 50 microseconds. */
const ASIDE_SPINS = 2000
/** A sleeper looks again this often, in case the holder was ended before it could wake anyone. */
const PARK_MS = 50
const pause: () => void = (Atomics as unknown as { pause?: () => void }).pause ?? (() => {})

/** A page found the lock taken, and may not wait for it. It has changed nothing yet, so it can do all of it again later. */
export class LockTaken extends Error {}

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
    return false
  }

  /** Takes the lock if it is free this moment. Never waits, so a page may use it at any time. */
  tryTake(): boolean {
    if (Atomics.compareExchange(this.words, Head.LOCK, 0, this.owner) !== 0) return false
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

  /** For a page, which may not wait. The next operation takes the lock as it is. False after `limitMs`, or once it `isPointless` to go on. */
  async takeAsync(limitMs = Infinity, isPointless = (): boolean => false): Promise<boolean> {
    const end = performance.now() + limitMs
    while (!this.tryAsWaiter()) {
      if (performance.now() > end || isPointless()) return false
      this.noteWaiter()
      await new Promise((resolve) => setTimeout(resolve))
    }
    return true
  }
  /** `gone` is proven stopped and held the lock. Its half-made change comes with it. */
  takeOver(): void {
    Atomics.store(this.words, Head.LOCK, this.owner | LOCK_WAITERS)
  }

  drop(): void {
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
