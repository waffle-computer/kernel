/** What the page asks for, by its own calls, and whether its mark in `Head.TURNS` says the same. */
import { LOCK_OWNER, LOCK_WAITERS, ONE_TURN, PAGE_WAITS } from "../../../kernel/core.ts"
import type { Note, Rules } from "../../threads.ts"
import { Seen } from "../watch.ts"
import { mayGiveUp, N, type PageCall } from "./plan.ts"
import { Moment, TurnProperty } from "./properties.ts"

export class PageAsks {
  /** Calls that are under way, and whether somebody else had the lock since each began. Otherwise it did not have to wait. */
  private readonly calls = new Map<number, boolean>()
  /**
   * The page waits, whether or not its mark says so. False once it had the lock, or once a writer that has waited for it in vain
   * has taken the mark back.
   */
  isAsking = false
  /** It has begun to say so. It may stand still in the middle of that for longer than anybody waits. */
  private isAboutToAsk = false
  /** How often it has left its mark. */
  marks = 0
  hasMark = false
  /** What the lock says, and whether that is still the same since the page has begun to say that it waits. */
  private lock = 0
  private isLockSame = false
  /** Turns that the page has counted for calls that are not over yet. */
  private turns = 0
  /** It has taken its mark back and counted no turn since. */
  private owesTurn = false
  private changes = 0
  private answers = 0

  constructor(
    private readonly rules: Rules,
    private readonly planned: readonly PageCall[],
    private readonly page: number,
  ) {}

  add(note: Note): void {
    const { actor, kind, a, b } = note
    if (kind === N.ENTER && actor === this.page) this.changes++
    if (kind === Seen.LOCK) this.change(note)
    if (kind === Seen.TURNS) this.mark(note)
    if (kind === Seen.TURNS && actor === this.page && (a ^ b) >= ONE_TURN) this.countTurn(note)
    if (kind === N.CALLS) this.calls.set(a, this.lock !== 0)
    if (kind === N.OVER) this.end(note)
    if (kind === N.ASKS) this.isAboutToAsk = this.isLockSame = true
    if (kind === N.ASKED) this.hasAsked(note)
  }
  /** One of its calls had to wait for the lock. */
  get hasWaited(): boolean {
    return this.waited > 0
  }
  private get waited(): number {
    return Array.from(this.calls.values()).filter(Boolean).length
  }
  private change({ actor, a: old, b: now }: Note): void {
    ;[this.lock, this.isLockSame] = [now, false]
    const isTaken = now !== 0 && (old & LOCK_OWNER) !== (now & LOCK_OWNER)
    if (!isTaken || actor === this.page) return
    for (const call of this.calls.keys()) this.calls.set(call, true)
  }
  /** Meanwhile a writer may have taken the mark back, and the lock may have been given back or taken by somebody else. */
  private hasAsked({ step }: Note): void {
    const isTold = this.lock === 0 || (this.lock & LOCK_WAITERS) !== 0 || !this.isLockSame
    this.rules.always(
      TurnProperty.ASKED,
      isTold && (this.hasMark || !this.isAboutToAsk),
      isTold
        ? "the page waits and has left no mark"
        : "the page waits, and the lock does not say so",
      `at step ${step}`,
    )
    this.isAsking ||= this.isAboutToAsk
  }
  /** Each call that had to wait counts one turn, once it had the lock or gives up. */
  private countTurn({ step }: Note): void {
    this.turns++
    this.owesTurn = false
    this.rules.always(
      TurnProperty.EARNED,
      this.turns <= this.waited,
      "the page counts a turn, and no call that had to wait is over",
      `at step ${step}`,
    )
  }
  private mark({ actor, a: old, b: now }: Note): void {
    this.hasMark = (now & PAGE_WAITS) !== 0
    if ((now & ~old & PAGE_WAITS) !== 0) this.marks++
    if ((old & ~now & PAGE_WAITS) === 0) return
    this.isAsking = this.isAboutToAsk = false
    if (actor === this.page) this.owesTurn = true
  }
  private end({ a: call, b: hadLock, step }: Note): void {
    const { rules, calls, planned } = this
    if (calls.get(call)) this.turns = Math.max(this.turns - 1, 0)
    calls.delete(call)
    rules.always(
      TurnProperty.COUNTED,
      !this.owesTurn,
      "the page has taken its mark back and counted no turn, so whoever waits for it waits on",
      `at step ${step}`,
    )
    if (hadLock === 0 && calls.size > 0) rules.sometimes(Moment.GAVE_UP_BESIDE)
    const what = planned[call]
    if (what) {
      this.answers += hadLock
      const detail = `call ${call} at step ${step}`
      rules.always(
        TurnProperty.ANSWERED,
        hadLock === 1 || mayGiveUp(what),
        "a call that may not give up did not have the lock",
        detail,
      )
    }
    // While another call still waits, it says so again at its next look.
    if (calls.size > 0) return
    this.isAsking = this.isAboutToAsk = false
    rules.always(
      TurnProperty.MARK,
      !this.hasMark,
      "no call of the page is left, and its mark still is",
      `at step ${step}`,
    )
  }
  finish(): void {
    const { rules, planned, changes, answers } = this
    if (planned.length === 0) return
    rules.always(
      TurnProperty.ANSWERED,
      changes === answers,
      "the page was told something else than it has done",
      `${answers} calls had the lock, and there were ${changes} changes`,
    )
  }
}
