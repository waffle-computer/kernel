/** What the page asks for, whether it marks a busy lock and which of its calls run. */
import { LOCK_OWNER, LOCK_WAITERS } from "../../../../kernel/tables/store.ts"
import type { Note, Rules } from "../../threads.ts"
import { Seen } from "../watch.ts"
import { Call, N, type PageCall } from "./plan.ts"
import { Moment, TurnProperty } from "./properties.ts"

interface Asking {
  /** Somebody else had the lock since this call began. Otherwise it did not have to wait. */
  hasWaited: boolean
  readonly mayGiveUp: boolean
}
export class PageAsks {
  /** Calls that are under way. */
  private readonly calls = new Map<number, Asking>()
  /** What the lock says, and whether that is still the same since the page has begun to say that it waits. */
  private lock = 0
  private isLockSame = false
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
    if (kind === N.CALLS) this.calls.set(a, { hasWaited: this.lock !== 0, mayGiveUp: b === 1 })
    if (kind === N.OVER) this.end(note)
    if (kind === N.ASKS) this.isLockSame = true
    if (kind === N.ASKED) this.hasAsked(note)
  }
  private change({ actor, a: old, b: now }: Note): void {
    ;[this.lock, this.isLockSame] = [now, false]
    const isTaken = now !== 0 && (old & LOCK_OWNER) !== (now & LOCK_OWNER)
    if (!isTaken) return
    if (actor === this.page) return
    for (const call of this.calls.values()) call.hasWaited = true
  }
  private hasAsked({ step }: Note): void {
    this.rules.always(
      TurnProperty.ASKED,
      this.lock === 0 || (this.lock & LOCK_WAITERS) !== 0 || !this.isLockSame,
      "the page waits, and the lock does not say so",
      `at step ${step}`,
    )
  }
  private end({ a: call, b: hadLock, step }: Note): void {
    const { rules, calls } = this
    const { hasWaited, mayGiveUp } = calls.get(call)!
    calls.delete(call)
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
