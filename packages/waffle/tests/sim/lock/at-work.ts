/** Whether the word that says who is at work fits to the word of the lock. The kernel itself looks at that only when somebody begins. */
import { LOCK_OWNER } from "../../../kernel/tables/store.ts"
import type { Note, Rules } from "../threads.ts"
import type { Owners } from "./owners.ts"
import { LockProperty } from "./properties.ts"
import { Seen } from "./watch.ts"

export class AtWork {
  /** The owner's part of a lock's word, or 0. */
  private name = 0
  constructor(
    private readonly rules: Rules,
    private readonly owners: Owners,
  ) {}
  /** After `Owners` has seen the same note. */
  add({ actor, kind, b: now, step }: Note): void {
    if (kind !== Seen.WORKS && kind !== Seen.LOCK) return
    if (kind === Seen.WORKS) this.name = now
    const { name, owners } = this
    if (name === 0) return
    const has = owners.word & LOCK_OWNER
    // From one that was told to stop anybody may take it. The page takes it over from one that is gone, and only then puts its own
    // name here.
    this.rules.always(
      LockProperty.ALONE,
      (name === has && !owners.isStopped) || owners.isWithPageAfter(name),
      "somebody is at work and has lost the lock",
      `${name} is at work, and ${has} has the lock, after what actor ${actor} did at step ${step}`,
    )
  }
}
