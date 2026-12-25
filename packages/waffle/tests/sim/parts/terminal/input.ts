/** What was typed, on its way to whoever reads. */
import { Lflag, TermiosWord } from "../../../kernel/core.ts"
import type { Rules } from "../../threads.ts"
import type { Run } from "../runs.ts"
import type { Changed } from "./changed.ts"
import { isTypedLetter, keysOf, NEW_LINE, runsIn } from "./letters.ts"
import { Key, Saw, type TerminalPlan } from "./plan.ts"
import { TerminalMoment, TerminalProperty } from "./properties.ts"
import { settingsOf } from "./tables.ts"

const { INPUT, LINES } = TerminalProperty
const isInput = (key: number): boolean => isTypedLetter(key) || key === NEW_LINE

export interface Looked {
  /** Keys that the terminal has looked at. */
  readonly keys: readonly number[]
  /** Only what else has changed can tell whether it has looked at these, or whether somebody has thrown them away. */
  readonly isUnsure: boolean
  /** Letters were thrown away before the terminal could look at them. */
  readonly isUnseen: boolean
}

export class Input {
  /** Everything in the order in which it is typed. A position in the terminal's ring for typed keys counts these. */
  private readonly keys: readonly number[]
  /** What the terminal has looked at and nobody has read, and at which position it begins. */
  private held: number[] = []
  private from = 0
  /** Where lines end that somebody may read. */
  private ends: number[] = []
  private looked = 0
  isWhole: boolean
  isShown: boolean

  constructor(
    private readonly rules: Rules,
    plan: TerminalPlan,
  ) {
    this.keys = keysOf(plan).flatMap((keys) => Array.from(keys))
    const flags = settingsOf(plan.mode, plan.holdsBack)[TermiosWord.LFLAG]!
    this.isWhole = (flags & Lflag.ICANON) !== 0
    this.isShown = (flags & Lflag.ECHO) !== 0
  }
  private get end(): number {
    return this.from + this.held.length
  }
  /** The key that the terminal looks at next will interrupt programs. */
  get isInterruptNext(): boolean {
    return this.keys[this.looked] === (Key.INTERRUPT as number)
  }
  /** Whether a reader could have something at once. A reader that waits for more keys gets those that are there after a while. */
  get isReady(): boolean {
    return this.isWhole ? this.ends.length > 0 : this.held.length > 0
  }
  get unseen(): number {
    return this.keys.length - this.looked
  }

  settings(flags: number): void {
    const wasWhole = this.isWhole
    this.isWhole = (flags & Lflag.ICANON) !== 0
    this.isShown = (flags & Lflag.ECHO) !== 0
    if (!this.isWhole) this.ends = []
    // What can be read already stays like that.
    else if (!wasWhole && this.held.length > 0) this.ends.push(this.end)
  }

  /** A reader has taken this much of it. What it should have got. */
  read(change: Changed, most: number): readonly Run[] {
    const end = this.isWhole ? (this.ends[0] ?? this.from) : this.end
    const [should, does] = [Math.min(most, end - this.from), change.by(Saw.READ)]
    this.rules.always(
      LINES,
      does === should,
      this.isWhole
        ? "a reader did not get one line as a whole"
        : "a reader did not get all that was there",
      `${does} instead of ${should} bytes, ${change.where}`,
    )
    const bytes = this.held.splice(0, does)
    this.from += does
    while (this.ends.length > 0 && this.ends[0]! <= this.from) this.ends.shift()
    return runsIn(Uint8Array.from(bytes))
  }

  /** The terminal has looked at typed keys, or somebody has thrown some away. */
  look(change: Changed, mayDrop: boolean): Looked {
    const keys = this.keys.slice(this.looked, this.looked + change.by(Saw.RAW))
    this.looked += keys.length
    const letters = keys.filter(isInput)
    const added = change.by(Saw.EDIT)
    const isUnseen = letters.length > 0 && added <= 0
    this.rules.always(
      INPUT,
      isUnseen || added < 0 ? mayDrop : added === letters.length,
      "typed letters are lost, or there are more than were typed",
      `${letters.length} letters and ${added} more to read, ${change.where}`,
    )
    if (!isUnseen) this.add(letters)
    if (added < 0) this.held.length += added
    if (change.now(Saw.READ) !== undefined) this.drop(change, mayDrop)
    this.fit(change)
    return {
      keys: isUnseen ? [] : keys,
      isUnsure: mayDrop && letters.length === 0 && keys.length > 0,
      isUnseen,
    }
  }
  private add(letters: readonly number[]): void {
    for (const letter of letters) {
      this.held.push(letter)
      if (this.isWhole && letter === NEW_LINE) this.ends.push(this.end)
    }
  }
  private drop(change: Changed, mayDrop: boolean): void {
    const { rules, isInterruptNext } = this
    rules.always(
      INPUT,
      mayDrop || isInterruptNext,
      "input was thrown away, and nobody asked for that",
      `${this.held.length} bytes, ${change.where}`,
    )
    rules.sometimes(isInterruptNext ? TerminalMoment.INTERRUPTED : TerminalMoment.DROPPED)
    this.from = this.end
    this.held = []
    this.ends = []
  }
  /** Both ends of what is held are where the terminal says. */
  private fit(change: Changed): void {
    const [from, end] = [change.now(Saw.READ) ?? this.from, change.now(Saw.EDIT) ?? this.end]
    this.rules.always(
      INPUT,
      from === this.from && end === this.end,
      "the terminal holds more or less input than there is",
      `from ${this.from} to ${this.end}, ${change.where}`,
    )
  }
  /** The key that interrupts leaves nothing that was typed before it. */
  interrupted(change: Changed): void {
    this.rules.always(
      INPUT,
      this.held.length === 0,
      "somebody can read what was typed before the key that interrupts",
      `${this.held.length} bytes, ${change.where}`,
    )
  }
}
