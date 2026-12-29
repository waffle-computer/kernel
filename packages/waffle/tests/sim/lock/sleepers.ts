/** Who sleeps for the lock, and whether anybody still has to tell them. */
import { LOCK_WAITERS } from "../../../kernel/tables/store.ts"
import { Happened, type Note } from "../threads.ts"
import { For, Seen, wordOf } from "./watch.ts"

export interface Sleeper {
  readonly actor: number
  readonly word: For
  /** In microseconds, as all times here. */
  readonly since: number
}

export class Sleepers {
  private asleep: readonly Sleeper[] = []
  /** Whom somebody woke for the lock and who has done nothing since, and when. */
  private readonly woken = new Map<number, number>()
  /** Who has freed the lock and has done nothing since, so whoever sleeps may not have been told yet. */
  private readonly dropping = new Map<number, number>()
  /** Who does nothing more: it is gone, or was told to stop. */
  private readonly out = new Set<number>()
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
      return this.tell(a, b, at)
    }
    this.hasGoneOn(actor)
    if (kind === Seen.SLEEPS) this.fallAsleep(note)
    if (kind === Seen.LOCK && b === 0 && (a & LOCK_WAITERS) !== 0) this.dropping.set(actor, at)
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
  }
  private fallAsleep({ actor, a: word, at }: Note): void {
    const sleeper = { actor, word, since: at }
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
  /** The page has settled the lost Worker's change and woken the sleepers. */
  forget(actor: number): void {
    this.hasGoneOn(actor)
    this.woken.delete(actor)
  }

  /**
   * For a `Happened.MISSED`: what the sleeper was not told. Everybody who can still do something has done it by then, so only one
   * that is out or was cut off just there may have left it undone.
   */
  missed({ actor, b: address }: Note): For | undefined {
    const word = wordOf(address)
    const sleeper = this.asleep.find((one) => one.actor === actor && one.word === word)
    if (!sleeper) return undefined
    if (this.isLeftBy(this.woken, sleeper) || this.isLeftBy(this.dropping, sleeper))
      return undefined
    if (this.cut.some((at) => at >= sleeper.since)) return undefined
    return word
  }
  private isLeftBy(times: ReadonlyMap<number, number>, { since }: Sleeper): boolean {
    return Array.from(times).some(([actor, at]) => at >= since && this.out.has(actor))
  }
}
