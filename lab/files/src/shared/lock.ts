import { Head } from "./layout.ts"

const SPINS = 200
const PARK_MS = 50
/** A page that has looked this long gives up: only a Worker that died in a change holds the lock that long. */
const PAGE_LIMIT_MS = 3000
const pause: () => void = (Atomics as unknown as { pause?: () => void }).pause ?? (() => {})

/**
 * One lock for every change, held for about a microsecond. Its word is the holder's Worker number, so
 * whoever learns that a Worker is gone can tell whether it held the lock.
 */
export class SharedLock {
  spins = 0
  parks = 0
  /** A page may not stop in `Atomics.wait`, so it keeps looking. */
  mayPark = true
  constructor(
    private readonly words: Int32Array,
    private readonly owner: number,
  ) {}

  /** True when this Worker still had it: an earlier call threw, as with a full stack, and left a change open. */
  take(): boolean {
    const before = Atomics.compareExchange(this.words, Head.LOCK, 0, this.owner)
    if (before === this.owner) return true
    if (before !== 0) this.win()
    if (this.words[Head.RETIRED + this.owner] !== 0) this.leave()
    return false
  }

  /** This Worker is being stopped. Whoever stops it holds the lock while saying so, so nothing is half done. */
  private leave(): never {
    // Not a plain store: somebody may have taken the lock over already.
    Atomics.compareExchange(this.words, Head.LOCK, this.owner, 0)
    Atomics.notify(this.words, Head.LOCK, 1)
    for (;;) Atomics.wait(this.words, Head.RETIRED + this.owner, 1)
  }

  held(): boolean {
    return Atomics.load(this.words, Head.LOCK) === this.owner
  }

  private win(): void {
    const w = this.words
    const limit = this.mayPark ? Infinity : performance.now() + PAGE_LIMIT_MS
    for (;;) {
      for (let i = 0; i < SPINS; i++) {
        pause()
        if (Atomics.load(w, Head.LOCK) === 0 && Atomics.compareExchange(w, Head.LOCK, 0, this.owner) === 0) return
      }
      this.spins++
      if (this.takeFromRetired()) return
      if (this.mayPark) this.park()
      else if (performance.now() > limit) throw new Error(`the lock is still with ${Atomics.load(w, Head.LOCK)}`)
    }
  }

  /**
   * A Worker that is being stopped can win the lock once more and be gone before it gives it back. It
   * changes nothing after its mark was set, so the lock can be taken from it at any time.
   */
  private takeFromRetired(): boolean {
    const w = this.words
    const holder = Atomics.load(w, Head.LOCK)
    if (holder === 0 || Atomics.load(w, Head.RETIRED + holder) === 0) return false
    return Atomics.compareExchange(w, Head.LOCK, holder, this.owner) === holder
  }

  private park(): void {
    const w = this.words
    Atomics.add(w, Head.WAITERS, 1)
    const holder = Atomics.load(w, Head.LOCK)
    if (holder !== 0) {
      this.parks++
      Atomics.wait(w, Head.LOCK, holder, PARK_MS)
    }
    Atomics.sub(w, Head.WAITERS, 1)
  }

  drop(): void {
    const w = this.words
    Atomics.store(w, Head.LOCK, 0)
    if (Atomics.load(w, Head.WAITERS) > 0) Atomics.notify(w, Head.LOCK, 1)
  }
}
