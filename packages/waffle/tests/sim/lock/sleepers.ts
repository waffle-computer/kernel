/** Who sleeps for the lock or for a turn, and whether anybody still has to tell them. */
import { LOCK_WAITERS, ONE_TURN } from "../../../kernel/tables/store.ts"
import { Happened, type Note } from "../threads.ts"
import { For, Seen, wordOf } from "./watch.ts"

export interface Sleeper {
  readonly actor: number
  readonly word: For
  /** In microseconds, as all times here. */
  readonly since: number
  readonly until: number
  /** The word that counts turns as it was then. */
  readonly turns: number
}

export class Sleepers {
  private asleep: readonly Sleeper[] = []
  /** Whom somebody woke for the lock and who has done nothing since, and when. */
  private readonly woken = new Map<number, number>()
  /** Who has freed the lock and has done nothing since, so whoever sleeps may not have been told yet. */
  private readonly dropping = new Map<number, number>()
  /** The same for one that has counted a turn. */
  private readonly counting = new Map<number, number>()
  /** Who does nothing more: it is gone, or was told to stop. */
  private readonly out = new Set<number>()
  private turns = 0
  /** When somebody was woken for the lock or had freed it, whose code was then cut off, so that whoever sleeps heard nothing. */
  private readonly cut: number[] = []

  add(note: Note): void {
    const { actor, kind, a, b, at } = note
    // All others are what happened to an actor, and nothing that it did.
    if (kind === Happened.DIED) return this.die(actor)
    if (kind === Happened.CUT_OFF) return this.cutOff(actor)
    if (kind < 0) return
    if (kind === Seen.WAKES) {
      this.dropping.delete(actor)
      this.counting.delete(actor)
      return this.tell(a, b, at)
    }
    this.hasGoneOn(actor)
    if (kind === Seen.SLEEPS) this.fallAsleep(note)
    if (kind === Seen.LOCK && b === 0 && (a & LOCK_WAITERS) !== 0) this.dropping.set(actor, at)
    if (kind !== Seen.TURNS) return
    this.turns = b
    if ((a ^ b) >= ONE_TURN) this.counting.set(actor, at)
  }
  private die(actor: number): void {
    this.out.add(actor)
    this.wake((one) => one.actor === actor)
  }
  private cutOff(actor: number): void {
    const since = this.woken.get(actor) ?? this.dropping.get(actor)
    if (since !== undefined) this.cut.push(since)
  }
  /** Nobody has woken this one, and it does something again. */
  hasSleptLong({ actor, kind }: Note): boolean {
    return kind >= 0 && this.asleep.some((one) => one.actor === actor)
  }
  /** Whoever does something does not sleep, also when only its time limit was over. */
  private hasGoneOn(actor: number): void {
    this.wake((one) => one.actor === actor)
    // One that was told to stop only tidies up, and looks at the lock no more.
    if (!this.out.has(actor)) this.woken.delete(actor)
    this.dropping.delete(actor)
    this.counting.delete(actor)
  }
  private fallAsleep({ actor, a: word, b: limit, at }: Note): void {
    const sleeper = { actor, word, since: at, until: at + limit, turns: this.turns }
    this.asleep = this.asleep.concat(sleeper)
  }
  private tell(word: number, bits: number, at: number): void {
    const isWoken = (one: Sleeper): boolean =>
      one.word === (word as For) && (bits & (1 << one.actor)) !== 0
    if (word === For.LOCK)
      for (const one of this.asleep) if (isWoken(one)) this.woken.set(one.actor, at)
    this.wake(isWoken)
  }
  private wake(isAwake: (one: Sleeper) => boolean): void {
    this.asleep = this.asleep.filter((one) => !isAwake(one))
  }
  /**
   * One that was told to stop does not look at the lock again. If it was woken for the lock, nobody else hears that this is free
   * until the page has made up for it.
   */
  leaves(actor: number): void {
    const since = this.woken.get(actor)
    this.hasGoneOn(actor)
    this.out.add(actor)
    if (since !== undefined) this.woken.set(actor, since)
  }
  /**
   * The page has made up for whatever this actor did not come to, and whoever sleeps for the lock hears of it. A writer that
   * stepped aside does not. It sleeps for a short time only.
   */
  forget(actor: number): void {
    const counted = this.counting.get(actor)
    this.hasGoneOn(actor)
    this.woken.delete(actor)
    if (counted !== undefined) this.counting.set(actor, counted)
  }

  /** Whoever sleeps for the lock now, unless its time limit is over. */
  forLock(now: number): readonly Sleeper[] {
    return this.asleep.filter(({ word, until }) => word === For.LOCK && until > now)
  }
  isAsleep(sleeper: Sleeper): boolean {
    return this.asleep.includes(sleeper)
  }
  /**
   * Somebody was woken for the lock after this one had fallen asleep, and has not come yet, or has freed it and not said so
   * yet. It may be gone, or stand still. Until then nobody else hears that the lock is free.
   */
  isHeldUp({ since }: Sleeper): boolean {
    return isLater(this.woken, since) || isLater(this.dropping, since)
  }
  /**
   * For a `Happened.MISSED`: what the sleeper was not told. Everybody who can still do something has done it by then, so only one
   * that is out or was cut off just there may have left it undone.
   */
  missed({ actor, b: address }: Note): For | undefined {
    const word = wordOf(address)
    const sleeper = this.asleep.find((one) => one.actor === actor && one.word === word)
    if (!sleeper) return undefined
    if (word === For.LOCK)
      return this.isLeftBy(this.woken, sleeper) ||
        this.isLeftBy(this.dropping, sleeper) ||
        this.cut.some((at) => at >= sleeper.since)
        ? undefined
        : word
    // The mark of the page alone is no turn.
    const hasTurn = (sleeper.turns ^ this.turns) >= ONE_TURN
    return hasTurn && !this.isLeftBy(this.counting, sleeper) ? word : undefined
  }
  private isLeftBy(times: ReadonlyMap<number, number>, { since }: Sleeper): boolean {
    return Array.from(times).some(([actor, at]) => at >= since && this.out.has(actor))
  }
}
const isLater = (times: ReadonlyMap<number, number>, since: number): boolean =>
  Array.from(times.values()).some((at) => at >= since)
