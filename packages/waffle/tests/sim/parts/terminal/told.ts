/** Up to where the page may take output. The kernel says so in a word of its own, right after the change that printed it counts. */
import { NOBODY } from "../../lock/owners.ts"
import { Happened, type Note } from "../../threads.ts"
import { Saw } from "./plan.ts"

export class Told {
  /** Who has printed something that counts, and has done nothing since. */
  private owes = NOBODY
  /** Where in the output that begins. */
  private from = 0
  private takenTo = 0
  /** That one has ended, so the page was not told. Whoever only looks at the row says up to where, but does not call the page. */
  private isOwed = false

  add({ actor, kind, b }: Note): void {
    if (kind === Saw.TAIL) this.takenTo = b
    if (actor !== this.owes) return
    this.isOwed = kind === Happened.DIED
    this.owes = NOBODY
  }
  /** What this actor has printed counts from now on. */
  prints(actor: number, from: number): void {
    this.owes = actor
    this.from = from
  }
  /** Whoever printed last has ended before it told the page, and the page has all that came before. */
  get isMissing(): boolean {
    return this.isOwed && this.takenTo === this.from
  }
}
