import { Head } from "./layout.ts"

const SPINS = 200
const PARK_MS = 50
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
    this.drop()
    for (;;) Atomics.wait(this.words, Head.RETIRED + this.owner, 1)
  }

  held(): boolean {
    return Atomics.load(this.words, Head.LOCK) === this.owner
  }

  private win(): void {
    const w = this.words
    for (;;) {
      for (let i = 0; i < SPINS; i++) {
        pause()
        if (Atomics.load(w, Head.LOCK) === 0 && Atomics.compareExchange(w, Head.LOCK, 0, this.owner) === 0) return
      }
      this.spins++
      if (!this.mayPark) continue
      Atomics.add(w, Head.WAITERS, 1)
      const holder = Atomics.load(w, Head.LOCK)
      if (holder !== 0) {
        this.parks++
        Atomics.wait(w, Head.LOCK, holder, PARK_MS)
      }
      Atomics.sub(w, Head.WAITERS, 1)
    }
  }

  drop(): void {
    const w = this.words
    Atomics.store(w, Head.LOCK, 0)
    if (Atomics.load(w, Head.WAITERS) > 0) Atomics.notify(w, Head.LOCK, 1)
  }
}
