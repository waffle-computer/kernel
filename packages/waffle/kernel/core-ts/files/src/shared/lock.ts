import { Head, IS_RETIRED, LOCK_NUMBER, LOCK_OWNER, LOCK_WAITERS, ONE_TURN, ownerWord, PAGE_WAITS } from "./layout.ts"
import { nextTurn, sleep } from "./sleep.ts"

const SPINS = 200
/** Longer than it takes to wake up, which is up to 50 microseconds. */
const ASIDE_SPINS = 2000
/** So long at the most it waits for somebody to have their turn: on a busy computer, whoever is woken does not run at once. */
const ASIDE_MS = 1
/** The same for a page, which may be busy, or wait for a timer. WebKit has one every eight milliseconds. */
const ASIDE_FOR_PAGE_MS = 10
/** So long a page looks again whenever it has nothing else to do. Whoever still has the lock then may have been ended with it. */
const EAGER_MS = 10
/** A sleeper looks again this often, in case the holder was ended before it could wake anyone. */
const PARK_MS = 50
const pause: () => void = (Atomics as unknown as { pause?: () => void }).pause ?? (() => {})

/** Only tests set this: `bunfig.toml` for Bun, `tests/kernel/runner/sites.ts` for browsers. Without it there are none of these looks, whoever builds this. */
declare const LOCK_CHECKS: boolean | undefined
const isChecked = typeof LOCK_CHECKS !== "undefined" && LOCK_CHECKS

/** Milliseconds, the same for every Worker. */
const clock = (): number => Date.now() | 0
/** From where a lock was last taken from somebody in this thread. A page has two objects for the same lock. */
let tookIn: string | undefined

/** A page found the lock taken, and may not wait for it. It has changed nothing yet, so it can do all of it again later. */
export class LockTaken extends Error {}
/** Every message of the next one begins so. A test in a browser gets no more than the message. */
export const LOCK_MISUSED = "lock misused"
/** Somebody has changed the tables without the lock, or a page has kept it. Only test builds look for it. */
export class LockMisused extends Error {}

/** Nothing when somebody else has the lock. */
export function unlessTaken<T>(call: () => T): { readonly answer: T } | undefined {
  try {
    return { answer: call() }
  } catch (error) {
    if (error instanceof LockTaken) return undefined
    throw error
  }
}

/** Work under the lock. It is over when it returns, so it can't be a promise: the lock would be given back before the work is done. */
export type UnderLock<T> = () => Settled<T>
export type Settled<T> = T extends PromiseLike<unknown> ? never : T

function holderOf(words: Int32Array): number {
  return Atomics.load(words, Head.LOCK) & LOCK_NUMBER
}

function isRetired(words: Int32Array, owner: number, alive: number): boolean {
  return Atomics.load(words, Head.RETIRED + owner) !== alive
}

interface PageWait {
  again<T>(work: () => T | undefined): Promise<T>
}
/**
 * Wait for a call that takes the lock by itself, as each in Rust does. When somebody else has it, the call has changed
 * nothing, and is made again. So it is one change, or the caller knows how far it got.
 */
async function whenFree<T>(page: PageWait, call: UnderLock<T>, limitMs = Infinity, isPointless = (): boolean => false): Promise<T | undefined> {
  const begin = performance.now()
  const look = (): { readonly answer: T | undefined } | undefined => {
    const done = unlessTaken(call)
    if (done) return done
    return performance.now() - begin > limitMs || isPointless() ? { answer: undefined } : undefined
  }
  const done = look() ?? (await page.again(look))
  return done.answer
}

/**
 * Puts `next` in place of whatever says that Worker `number` has the lock, and answers what that was. 0 when somebody else has
 * it, or nobody. Whoever takes the lock from a Worker or frees it for one does it here, because a look alone says nothing: a
 * Worker that was told to stop may have won the lock once more, and whoever waits may take it from there at any time.
 */
function replaceOwner(w: Int32Array, number: number, next: number, chaos?: () => void): number {
  for (;;) {
    const seen = Atomics.load(w, Head.LOCK)
    if ((seen & LOCK_NUMBER) !== number) return 0
    chaos?.()
    // It fails when somebody has just noted in the same word that they wait. The lock is still that Worker's then.
    if (Atomics.compareExchange(w, Head.LOCK, seen, next) === seen) return seen
  }
}
/** Frees the lock if Worker `number` has it. Whatever that Worker had begun is undone or finished, or it had begun nothing. Answers as `replaceOwner`. */
export function freeFor(w: Int32Array, number: number, chaos?: () => void): number {
  const seen = replaceOwner(w, number, 0, chaos)
  if (seen !== 0) Atomics.notify(w, Head.LOCK, 1)
  return seen
}

/**
 * One lock for every change to the shared memory, held for about a microsecond. Its word says who has it, so
 * whoever learns that a Worker is gone can tell whether it held the lock, and `LOCK_WAITERS` when somebody may be
 * asleep on it. Taking it is one compare-and-swap and giving it back one exchange.
 */
export class SharedLock {
  spins = 0
  parks = 0
  /** A page never waits here, neither asleep nor in a loop. What it does without the lock in hand can throw `LockTaken`. */
  mayPark = true
  /** The word in `Head.RETIRED` as long as this Worker may change something. */
  readonly alive: number
  /** What the lock says when this Worker has it. */
  readonly mine: number
  /** Made by the Worker that has the number `owner` now, and of no use once somebody else has it. */
  constructor(
    /** The store's words, so that `Head` counts from their start. */
    private readonly words: Int32Array,
    readonly owner: number,
  ) {
    this.alive = Atomics.load(words, Head.RETIRED + owner) & ~IS_RETIRED
    this.mine = ownerWord(owner, this.alive)
  }

  /** Test hook, called where others can come in between: after a look at who has the lock, and before what follows from it. */
  chaos: (() => void) | undefined

  /** Runs each time the lock was given back, to do what others left to whoever has it next. It must cost nothing when there is nothing. */
  onDropped: (() => void) | undefined

  /** What a Worker does that was told to stop. It holds nothing any more. */
  onRetired: () => never = () => {
    for (;;) sleep(this.words, Head.RETIRED + this.owner, this.alive | IS_RETIRED)
  }

  /**
   * True when this Worker still had it: an earlier call threw, as with a full stack, and left a change open. A Worker that was told
   * to stop leaves nothing open, because nobody says so to one in the middle of a change. So then the lock is all that it has.
   */
  take(): boolean {
    const before = Atomics.compareExchange(this.words, Head.LOCK, 0, this.mine)
    const isLeft = (before & LOCK_OWNER) === this.mine
    if (before !== 0 && !isLeft) this.win()
    if (this.words[Head.RETIRED + this.owner] !== this.alive) this.leave()
    // It may have been cut short before it noted its work, or after it noted the end.
    this.noteWork(isLeft ? this.owner : 0)
    return isLeft
  }

  /** Takes the lock if it is free this moment. Never waits, so a page may use it at any time. */
  tryTake(): boolean {
    if (Atomics.compareExchange(this.words, Head.LOCK, 0, this.mine) !== 0) return false
    if (this.words[Head.RETIRED + this.owner] !== this.alive) {
      this.releaseFor(this.owner)
      return false
    }
    this.noteWork()
    return true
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
    const lost = freeFor(this.words, number, this.chaos)
    if (lost !== 0) this.noteLoss(lost)
    return lost !== 0
  }

  /** This Worker was told to stop, or is thought to be gone and has gone on. The page ends its programs, and tidies up after it. */
  get isRetired(): boolean {
    return isRetired(this.words, this.owner, this.alive)
  }

  /** The number of the Worker that has it, or 0. Only a hint, except for `held`: the lock can be somebody else's a moment later. */
  get holder(): number {
    return holderOf(this.words)
  }
  held(): boolean {
    return (Atomics.load(this.words, Head.LOCK) & LOCK_OWNER) === this.mine
  }

  /** Whoever ends a change must still have the lock. Otherwise the change was made beside somebody else's. */
  mustHold(): void {
    if (isChecked && !this.held()) this.onMisused(`${this.owner} gives the lock back, and ${this.holder} has it`)
  }
  /**
   * This Worker has the lock and begins to change something. `gone` had the lock before and was proven stopped. Nobody else can
   * be at work: who gives the lock back has said so before, and who was told to stop has not begun.
   */
  noteWork(gone = 0): void {
    if (!isChecked) return
    this.watchPage()
    const word = Atomics.exchange(this.words, Head.AT_WORK, this.mine)
    const before = word & LOCK_NUMBER
    if (before !== 0 && before !== gone) this.onMisused(`${this.owner} has the lock, and ${before} is at work under it${this.historyOf(word)}`)
    this.words[Head.WORK_AT] = clock()
  }
  /** This Worker has changed what it wanted, and gives the lock back next. */
  noteEnd(): void {
    if (!isChecked) return
    this.mustHold()
    const before = Atomics.exchange(this.words, Head.AT_WORK, 0) & LOCK_NUMBER
    if (before !== this.owner) this.onMisused(`${this.owner} gives the lock back, and ${before} is at work under it`)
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
  /** This Worker has taken the lock from the one that the word `lost` names, or freed it. */
  private noteLoss(lost: number): void {
    if (!isChecked) return
    this.words[Head.LOST_BY] = lost
    this.words[Head.LOST_TO] = this.mine
    this.words[Head.LOST_AT] = clock()
    tookIn = new Error().stack
  }
  /**
   * What the tables still know of the one that `word` names, which is at work without the lock. Only numbers, because every bundle
   * has this function: `word`, its mark in `Head.RETIRED`, the entries in the undo log, `clock` now, and then the words from
   * `Head.WORK_AT` to `LOST_AT`. Below them is from where this thread last took the lock from somebody, and where it is now.
   */
  private historyOf(word: number): string {
    const w = this.words
    const mark = Atomics.load(w, Head.RETIRED + (word & LOCK_NUMBER))
    const notes = w.subarray(Head.WORK_AT, Head.LOST_AT + 1)
    return `\n${[word, mark, w[Head.UNDO], clock(), notes].join(" ")}\ntook it: ${tookIn}\nnow: ${new Error().stack}`
  }
  onMisused = (what: string): void => {
    throw new LockMisused(`${LOCK_MISUSED}: ${what}`)
  }

  private win(): void {
    const w = this.words
    for (let i = 0; i < SPINS; i++) {
      pause()
      if (Atomics.load(w, Head.LOCK) === 0 && Atomics.compareExchange(w, Head.LOCK, 0, this.mine) === 0) return
    }
    this.spins++
    if (!this.mayPark) {
      // From a Worker that was told to stop and has won the lock once more, the page can take it too.
      if (this.tryAsWaiter()) return
      this.noteWaiter()
      throw new LockTaken(`the lock is with ${this.holder}`)
    }
    while (!this.tryAsWaiter()) this.park()
    this.countTurn()
  }

  /** Others may be asleep too, and only one of them was woken: the bit says so to whoever gives the lock back next. */
  private tryAsWaiter(): boolean {
    const w = this.words
    const seen = Atomics.load(w, Head.LOCK)
    // A Worker that is being stopped can win the lock once more and be gone before it gives it back. It changes
    // nothing after its mark was set, so the lock can be taken from it at any time. This may take long between the look and
    // the swap. When the number belongs to another Worker by then, that one has another word in the lock, and the swap fails.
    if (seen !== 0 && (Atomics.load(w, Head.RETIRED + (seen & LOCK_NUMBER)) & IS_RETIRED) === 0) return false
    this.chaos?.()
    if (Atomics.compareExchange(w, Head.LOCK, seen, this.mine | LOCK_WAITERS) !== seen) return false
    if (seen !== 0) this.noteLoss(seen)
    return true
  }

  /** False while this waits for somebody who takes the lock after it and has a turn then. */
  countsTurns = true
  /** This one had to wait, and has the lock now. Whoever has stepped aside can go on. */
  private countTurn(): void {
    if (!this.countsTurns) return
    Atomics.add(this.words, Head.TURNS, ONE_TURN)
    Atomics.notify(this.words, Head.TURNS)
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
    if (w[Head.RETIRED + this.owner] !== this.alive) this.onRetired()
  }

  /**
   * For a page, which may not wait: runs `change` as soon as the lock is free, in the same step. Nobody gets the lock through
   * a promise. Whoever waits for one goes on later, and by then another call of the page may have used the lock and given it back.
   * `change` gives the lock back. Undefined when it did not run: after `limitMs`, or once it `isPointless` to go on.
   */
  whenTaken<T>(change: UnderLock<T>): Promise<T>
  whenTaken<T>(change: UnderLock<T>, limitMs?: number, isPointless?: () => boolean): Promise<T | undefined>
  async whenTaken<T>(change: UnderLock<T>, limitMs = Infinity, isPointless = (): boolean => false): Promise<T | undefined> {
    const begin = performance.now()
    let hasLooked = false
    while (!this.tryAsWaiter()) {
      if (performance.now() - begin > limitMs || isPointless()) {
        if (hasLooked) this.endLooking()
        return undefined
      }
      hasLooked = true
      await this.nextLook(begin)
      // This is a new turn. If the lock is still ours, an earlier change threw and could not be undone. `change` finds that out like any other.
      if (this.held()) break
    }
    if (hasLooked) this.endLooking()
    // A Worker waits here too, and may have been told to stop meanwhile.
    if (this.words[Head.RETIRED + this.owner] !== this.alive) this.leave()
    // After an earlier change that threw, this Worker is at work already.
    this.noteWork(this.owner)
    return change()
  }
  whenFree<T>(call: UnderLock<T>, limitMs?: number, isPointless?: () => boolean): Promise<T | undefined> {
    return whenFree(this, call, limitMs, isPointless)
  }
  /** A page has found the lock taken, also when it looked first, at `begin`. This ends when it should look again. */
  nextLook(begin: number): Promise<void> {
    Atomics.or(this.words, Head.TURNS, PAGE_WAITS)
    this.noteWaiter()
    if (performance.now() - begin < EAGER_MS) return nextTurn()
    return new Promise((resolve) => setTimeout(resolve))
  }
  /** For a page that has found the lock taken: does `work` again until that answers something. Meanwhile a long write steps aside for it. */
  async again<T>(work: () => T | undefined): Promise<T> {
    const begin = performance.now()
    try {
      for (;;) {
        await this.nextLook(begin)
        const result = work()
        if (result !== undefined) return result
      }
    } finally {
      // Also when `work` throws, or a writer steps aside for a page that doesn't come.
      this.endLooking()
    }
  }
  /** After `nextLook` the page has had the lock, or it doesn't want it any more. */
  endLooking(): void {
    Atomics.and(this.words, Head.TURNS, ~PAGE_WAITS)
    this.countTurn()
  }
  /**
   * Takes the lock from Worker `gone`, which is proven stopped. If that worked, its half-made change comes with it, and only
   * then may it be undone. False when `gone` doesn't have the lock, or no longer: it changed nothing, and the lock has to be
   * waited for like any other time.
   */
  takeOver(gone: number): boolean {
    // Somebody may be asleep on the lock, and this makes sure that they are woken.
    const lost = replaceOwner(this.words, gone, this.mine | LOCK_WAITERS, this.chaos)
    if (lost === 0) return false
    this.noteLoss(lost)
    this.noteWork(gone)
    return true
  }

  drop(): void {
    this.noteEnd()
    this.hadWaiters = (Atomics.exchange(this.words, Head.LOCK, 0) & LOCK_WAITERS) !== 0
    if (this.hadWaiters) this.wakeOne()
    this.onDropped?.()
  }
  private wakeOne(): void {
    this.turns = Atomics.load(this.words, Head.TURNS)
    this.hasWoken = Atomics.notify(this.words, Head.LOCK, 1) > 0
  }
  private hadWaiters = false
  /** After the last `drop` that had somebody to wake: whether anybody slept, and `Head.TURNS` before that. */
  private hasWoken = false
  private turns = 0
  /**
   * After `drop`, for work that takes the lock again and again: wait until somebody who waited has had it.
   * Waking up takes much longer than taking a lock, so without this the one who works would win every time.
   *
   * The lock is free meanwhile. Linux, Go and parking_lot give it straight to somebody who has waited for long. Here everybody
   * else, and the page, would then wait for a Worker that may have no processor, or be ended before it runs.
   */
  stepAside(): void {
    if (!this.hadWaiters) return
    for (let i = 0; i < ASIDE_SPINS; i++) {
      if (this.isOver(Atomics.load(this.words, Head.TURNS))) return
      pause()
    }
    const forPage = (Atomics.load(this.words, Head.TURNS) & PAGE_WAITS) !== 0
    if (!this.mayPark || (!this.hasWoken && !forPage)) return
    if (this.awaitTurn(forPage ? ASIDE_FOR_PAGE_MS : ASIDE_MS)) return
    // Whoever was woken may never come. If there are others, the next one can. A page has to ask again.
    Atomics.and(this.words, Head.TURNS, ~PAGE_WAITS)
    Atomics.notify(this.words, Head.LOCK, 1)
  }
  private awaitTurn(limitMs: number): boolean {
    const end = performance.now() + limitMs
    for (;;) {
      const turns = Atomics.load(this.words, Head.TURNS)
      if (this.isOver(turns)) return true
      const left = end - performance.now()
      if (left <= 0) return false
      sleep(this.words, Head.TURNS, turns, left)
    }
  }
  /** Since the last `drop` somebody who waited has had the lock, and no page waits. Another writer that takes back a page's mark is no turn. */
  private isOver(turns: number): boolean {
    return ((turns ^ this.turns) & ~PAGE_WAITS) !== 0 && (turns & PAGE_WAITS) === 0
  }
  wakeAll(): void {
    Atomics.notify(this.words, Head.LOCK)
  }

  /** Worker `number` may change nothing from now on. Say so while holding the lock. */
  retire(number: number): void {
    // Whoever waits takes the lock from a Worker with this mark, so nobody may get it in the middle of a change.
    if (isChecked && !this.held()) this.onMisused(`${this.owner} tells ${number} to stop, and ${this.holder} has the lock`)
    Atomics.or(this.words, Head.RETIRED + number, IS_RETIRED)
    if (isChecked) this.words[Head.STOP_AT] = clock()
  }
  /** Worker `number` is proven stopped, and its number can be used again. Only who has the lock says so. */
  admit(number: number): void {
    // It is read and then written, so of two at once one would lose a turn.
    if (isChecked && !this.held()) this.onMisused(`${this.owner} lets ${number} begin again, and ${this.holder} has the lock`)
    const at = Head.RETIRED + number
    Atomics.store(this.words, at, (Atomics.load(this.words, at) | IS_RETIRED) + 1)
  }
}
