/** What the page asks for, by its own calls and by who has the lock, and whether its mark in `Head.TURNS` says the same. */
import { LOCK_OWNER, LOCK_WAITERS, ONE_TURN, PAGE_WAITS } from "../../../../kernel/tables/store.ts"
import type { Note, Rules } from "../../threads.ts"
import { Seen } from "../watch.ts"
import { Call, N, type PageCall } from "./plan.ts"
import { Moment, TurnProperty } from "./properties.ts"

interface Asking {
  /** Somebody else had the lock since this call began. Otherwise it did not have to wait. */
  hasWaited: boolean
  readonly mayGiveUp: boolean
}
/** Between the moment in which the page is about to say that it waits and the one in which it has said so. */
enum Saying {
  NOTHING = 0,
  BEGUN = 1,
  /** Meanwhile a writer has taken the mark back. The page may stand still there for longer than anybody waits. */
  TAKEN_BACK = 2,
}

export class PageAsks {
  /** Calls that are under way. */
  private readonly calls = new Map<number, Asking>()
  /**
   * The page waits, whatever its mark says. It has said so, and since then it neither had the lock nor ended a call. A writer that
   * has waited for it for as long as it must ends this too, until the next look of the page. `Asides` sees to it that nobody else
   * takes the mark back.
   */
  isAsking = false
  private saying = Saying.NOTHING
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
    private readonly page: number,
    /** The calls of each round. Those with higher numbers end a Worker, and change nothing. */
    private readonly planned: readonly PageCall[],
  ) {}

  add(note: Note): void {
    const { actor, kind, a, b } = note
    if (kind === N.ENTER && actor === this.page) this.changes++
    if (kind === Seen.LOCK) this.change(note)
    if (kind === Seen.TURNS) this.mark(note)
    if (kind === Seen.TURNS && actor === this.page && (a ^ b) >= ONE_TURN) this.countTurn(note)
    if (kind === N.CALLS) this.calls.set(a, { hasWaited: this.lock !== 0, mayGiveUp: b === 1 })
    if (kind === N.OVER) this.end(note)
    if (kind === N.ASKS) this.ask(note)
    if (kind === N.ASKED) this.hasAsked(note)
  }
  /** One of its calls had to wait for the lock. */
  get hasWaited(): boolean {
    return this.waited > 0
  }
  private get waited(): number {
    return Array.from(this.calls.values()).filter(({ hasWaited }) => hasWaited).length
  }
  private change({ actor, a: old, b: now }: Note): void {
    ;[this.lock, this.isLockSame] = [now, false]
    const isTaken = now !== 0 && (old & LOCK_OWNER) !== (now & LOCK_OWNER)
    if (!isTaken) return
    if (actor === this.page) return void (this.isAsking = false)
    for (const call of this.calls.values()) call.hasWaited = true
  }
  private ask({ step }: Note): void {
    ;[this.saying, this.isLockSame] = [Saying.BEGUN, true]
    this.owesNoTurn(step)
  }
  /** It takes its mark back only at the end of a call, and counts a turn with it. */
  private owesNoTurn(step: number): void {
    this.rules.always(
      TurnProperty.COUNTED,
      !this.owesTurn,
      "the page has taken its mark back and counted no turn, so whoever waits for it waits on",
      `at step ${step}`,
    )
  }
  /** Meanwhile a writer may have taken the mark back, and the lock may have been given back or taken by somebody else. */
  private hasAsked({ step }: Note): void {
    const isTold = this.lock === 0 || (this.lock & LOCK_WAITERS) !== 0 || !this.isLockSame
    const isTakenBack = this.saying === Saying.TAKEN_BACK
    this.saying = Saying.NOTHING
    this.rules.always(
      TurnProperty.ASKED,
      isTold && (this.hasMark || isTakenBack),
      isTold
        ? "the page waits and has left no mark"
        : "the page waits, and the lock does not say so",
      `at step ${step}`,
    )
    this.isAsking ||= !isTakenBack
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
  private mark({ actor, a: old, b: now, step }: Note): void {
    this.hasMark = (now & PAGE_WAITS) !== 0
    if ((now & ~old & PAGE_WAITS) !== 0) {
      this.marks++
      this.rules.always(
        TurnProperty.MARK,
        actor === this.page && this.saying !== Saying.NOTHING,
        "the mark of the page is there, and the page has not left it",
        `actor ${actor} at step ${step}`,
      )
    }
    if ((old & ~now & PAGE_WAITS) === 0) return
    this.isAsking = false
    if (actor === this.page) this.owesTurn = true
    else if (this.saying === Saying.BEGUN) this.saying = Saying.TAKEN_BACK
  }
  private end({ a: call, b: hadLock, step }: Note): void {
    const { rules, calls } = this
    const { hasWaited, mayGiveUp } = calls.get(call)!
    if (hasWaited) this.turns = Math.max(this.turns - 1, 0)
    calls.delete(call)
    this.owesNoTurn(step)
    if (hadLock === 0 && calls.size > 0) rules.sometimes(Moment.GAVE_UP_BESIDE)
    const what = this.planned[call]?.what
    if (what !== undefined) this.answers += hadLock
    if (what === Call.THROWS && hasWaited && calls.size > 0) rules.sometimes(Moment.THREW_BESIDE)
    rules.always(
      TurnProperty.ANSWERED,
      hadLock === 1 || mayGiveUp,
      "a call that may not give up did not have the lock",
      `call ${call} at step ${step}`,
    )
    // While another call still waits, it says so again at its next look.
    if (calls.size > 0) return
    this.isAsking = false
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
