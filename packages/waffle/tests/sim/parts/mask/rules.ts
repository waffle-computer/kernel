/** What a signal does to a thread that holds it back, and once it lets it in. */
import { NOBODY } from "../../lock/owners.ts"
import type { Note, Rules } from "../../threads.ts"
import { Called } from "../calls.ts"
import { PartRules } from "../rules.ts"
import { N, Role, Saw } from "./plan.ts"

export const MaskProperty = {
  /** A signal that is held back neither ends the process nor runs its handler. */
  HELD: "mask.held",
  /** It does what it is meant to do once, as soon as the thread lets it in, and nothing else. */
  ARRIVES: "mask.arrives",
} as const
export const MaskMoment = {
  /** The signal had to wait until the thread let it in. */
  WAITED: "mask.waited",
  /** It came when the thread already slept. */
  ASLEEP: "mask.came-while-asleep",
  /** The thread changed what it holds back while the one that sent the signal had the lock. */
  AT_ONCE: "mask.changed-during-the-sending",
  /** A call that holds the signal back changed the mask without the lock, or with it. The suite has to come to both ways. */
  BY_ITSELF: "mask.changed-by-itself",
  WITH_THE_LOCK: "mask.changed-with-the-lock",
} as const

export interface Meant {
  readonly isCaught: boolean
  readonly signal: number
  /** Of the thread that holds it back. */
  readonly row: number
  readonly memory: SharedArrayBuffer
}
class Story {
  readonly parts: PartRules
  /** The thread is between two calls that hold the signal back and let it in again. */
  private isHeld = false
  private isAsleep = false
  /** The thread changed its mask without the lock the last time. */
  private isByItself = false
  /** Signals that ended the thread, and those whose handlers ran. */
  readonly ends: number[] = []
  readonly handles: number[] = []
  /** What `kill` has answered. */
  readonly answers: number[] = []
  constructor(
    private readonly rules: Rules,
    private readonly row: number,
  ) {
    this.parts = new PartRules(rules, NOBODY)
  }
  add(note: Note): void {
    const { actor, kind, a, b } = note
    this.parts.add(note)
    if (actor === (Role.HOLDER as number)) this.isAsleep = kind === (Called.SLEEPS as number)
    switch (kind) {
      case N.HOLDS:
        return this.holds()
      case N.LETS_IN:
        return void (this.isHeld = false)
      case N.SENT:
        return void this.answers.push(a)
      case N.HANDLES:
        return this.arrives(note, a, this.handles)
      case Saw.ENDS:
        return a === this.row && b !== 0 ? this.arrives(note, b, this.ends) : undefined
      case Saw.WAITS:
        return b === 0 ? undefined : this.waits()
      case Saw.MASKS:
        return this.masks(actor)
    }
  }
  private holds(): void {
    this.isHeld = true
    this.rules.sometimes(this.isByItself ? MaskMoment.BY_ITSELF : MaskMoment.WITH_THE_LOCK)
  }
  private masks(actor: number): void {
    const { holder } = this.parts.lock.owners
    this.isByItself = holder !== actor
    if (holder === (Role.SENDER as number)) this.rules.sometimes(MaskMoment.AT_ONCE)
  }
  private waits(): void {
    if (this.isHeld) this.rules.sometimes(MaskMoment.WAITED)
    if (this.isAsleep) this.rules.sometimes(MaskMoment.ASLEEP)
  }
  private arrives({ step }: Note, signal: number, list: number[]): void {
    list.push(signal)
    const what = list === this.ends ? "it ended the process" : "its handler ran"
    this.rules.always(
      MaskProperty.HELD,
      !this.isHeld,
      `the thread held the signal back, and ${what}`,
      `signal ${signal} at step ${step}`,
    )
  }
}

export function check(rules: Rules, notes: readonly Note[], meant: Meant): void {
  const { isCaught, signal, row, memory } = meant
  const story = new Story(rules, row)
  for (const note of notes) story.add(note)
  const { ends, handles, answers } = story
  const [due, other] = isCaught ? [handles, ends] : [ends, handles]
  const isRight = due.length === 1 && due[0] === signal && other.length === 0
  rules.always(
    MaskProperty.ARRIVES,
    isRight,
    `the thread let the signal in, and ${isCaught ? "its handler did not run once" : "it did not end the process once"}`,
    `ended by [${ends.join(", ")}], handled [${handles.join(", ")}]`,
  )
  const isSent = answers.length === 1 && answers[0] === 0
  rules.always(MaskProperty.ARRIVES, isSent, "it could not be sent", answers.join(", "))
  story.parts.end(memory)
}
