/** Whether the page hears that there is room for the rest of what it types. */
import { RINGS } from "../../../../kernel/tables/terminal.ts"
import { type Note, type Rules, Happened } from "../../threads.ts"
import { MICROSECONDS } from "../../lock/watch.ts"
import { Called } from "../calls.ts"
import { actorFor, N, PAGE, Saw } from "./plan.ts"
import { idleAt, SOON } from "./idle.ts"
import { TerminalProperty, TOLD_OF_ROOM } from "./properties.ts"

/** The page also looks for room by itself. So without a word a long paste goes on too, but slowly. */
export class Room {
  /** Keys that the page has and the terminal has not. */
  private left = 0
  /** Where the page types next, and up to where it may type over keys. */
  private head = 0
  private taken = 0
  /** Whoever has made room and may still have to say so. */
  private readonly makers = new Set<number>()
  /** Those of them that have ended there. The page has to look when it has undone what they left. */
  private readonly ended = new Set<number>()
  /** Since when the page has to know, as `idleAt` counts. */
  private since: number | undefined
  /** Until then the page stands still, counted in the same way. */
  private heldUntil = 0

  constructor(private readonly rules: Rules) {}
  add(note: Note): void {
    const { actor, kind, a, b } = note
    this.goesOn(note)
    switch (kind) {
      case N.TYPES:
        this.left += a
        return
      case Happened.HELD:
        if (actor === PAGE) this.holds(idleAt(note) + a)
        return
      case Saw.TYPED:
        this.left -= b - a
        this.head = b
        return this.typed(note)
      case Saw.TAKEN: {
        const wasFull = !this.hasRoom
        this.taken = b
        // The one who took the keys may have ended before it could say so. Then somebody else does.
        if (wasFull) this.makes(note)
        return
      }
      case N.BURIED:
        if (this.ended.delete(actorFor(a))) this.knows(note)
        return
      case N.SHUTS:
        this.left = 0
        this.since = undefined
    }
  }
  private holds(until: number): void {
    this.heldUntil = until
    if (this.since !== undefined) this.since = Math.max(this.since, until)
  }
  /** Whoever makes the first room has to tell the page. Those after that rely on it. */
  private makes(note: Note): void {
    if (this.left === 0) return
    if (note.actor === PAGE) this.knows(note)
    else this.makers.add(note.actor)
  }
  /** Once a maker does something else, it has said so. */
  private goesOn(note: Note): void {
    const { actor, kind } = note
    if (!this.makers.has(actor)) return
    if (kind === Happened.DIED || kind === N.TOLD) {
      this.makers.delete(actor)
      this.ended.add(actor)
      return
    }
    if (kind !== Called.SLEEPS && N[kind] === undefined) return
    this.makers.delete(actor)
    this.knows(note)
  }
  private get hasRoom(): boolean {
    return this.head - this.taken < RINGS.raw
  }
  private get mayType(): boolean {
    return this.left > 0 && this.hasRoom
  }
  private knows(note: Note): void {
    if (!this.mayType || this.since !== undefined) return
    this.since = Math.max(idleAt(note), this.heldUntil)
  }
  private typed(note: Note): void {
    const { since } = this
    if (since === undefined) return
    // Somebody may have made more room while the page typed.
    this.since = this.mayType ? idleAt(note) : undefined
    const late = idleAt(note) - since
    this.rules.always(
      TerminalProperty.GOES_ON,
      late <= SOON,
      "the page had more keys, and nobody told it that there was room",
      `it typed ${late / MICROSECONDS} milliseconds late at step ${note.step}`,
    )
    this.rules.sometimes(TOLD_OF_ROOM)
  }
}
