/** Orders that depend on when somebody takes the kernel's lock or gives it back. */
import { LOCK_OWNER } from "../../../kernel/tables/store.ts"
import type { Access, Case, Outcome, Switch } from "../engine.ts"
import type { Note } from "../threads.ts"
import { Scripted } from "./scripted.ts"
import { isAboutLock, Seen } from "./watch.ts"

export type Script = readonly Switch[]
/** Between two of these it makes no difference to the lock when somebody else goes on. */
export const isAtLock = ({ address }: Access): boolean => isAboutLock(address)

export abstract class LockOrders<Plan> extends Scripted<Plan> {
  /** Of the last run that was looked at. */
  protected notes: readonly Note[] = []
  protected look(script: Script, more?: Partial<Case<Plan>>): Outcome<Plan> {
    const outcome = this.run(this.caseWith(script, more))
    this.notes = outcome.notes
    return outcome
  }
  protected noted(who: number, kind: number, after = 0): Note | undefined {
    return this.notes.find((note) => note.actor === who && note.kind === kind && note.step > after)
  }
  protected accessesOf(who: number, after = 0): readonly Access[] {
    return Array.from(this.accesses()).filter(({ actor, step }) => actor === who && step > after)
  }
  /** The accesses after step `after` of the run with which `who` takes the lock. */
  protected allTakes(who: number, after = 0): readonly Access[] {
    return this.changes(who, after, (now) => now !== 0)
  }
  /** The first of them. */
  protected takes(who: number, after = 0): Access | undefined {
    return this.allTakes(who, after)[0]
  }
  protected givesBack(who: number, after = 0): Access | undefined {
    return this.changes(who, after, (now) => now === 0)[0]
  }
  private changes(who: number, after: number, isIt: (now: number) => boolean): readonly Access[] {
    const steps = new Set(
      this.notes
        .filter(
          ({ actor, kind, a: old, b: now }) =>
            actor === who &&
            kind === (Seen.LOCK as number) &&
            ((old ^ now) & LOCK_OWNER) !== 0 &&
            isIt(now),
        )
        .map(({ step }) => step),
    )
    return this.accessesOf(who, after).filter(({ step }) => steps.has(step))
  }
}
