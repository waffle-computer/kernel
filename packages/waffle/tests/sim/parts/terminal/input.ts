/** What was typed, on its way to whoever reads. */
import { Lflag, TermiosWord } from "../../../../kernel/tables/termios.ts"
import type { Rules } from "../../threads.ts"
import type { Run } from "../runs.ts"
import type { Changed } from "./changed.ts"
import { isTypedLetter, keysOf, NEW_LINE, runsIn } from "./letters.ts"
import { Key, Saw, type TerminalPlan } from "./plan.ts"
import { TerminalMoment, TerminalProperty } from "./properties.ts"
import { settingsOf } from "./tables.ts"

const { INPUT, LINES } = TerminalProperty
const isInput = (key: number): boolean => isTypedLetter(key) || key === NEW_LINE

/** What may become of input besides that somebody reads it. */
export interface Fate {
  /** The shell has asked to throw away what the terminal has looked at. */
  readonly isAsked: boolean
  /** The terminal has room to show these keys. It leaves out those that it can't show when a key behind them interrupts. */
  hasRoomFor(keys: readonly number[]): boolean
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
  /** How many of the keys the page has typed by now. */
  private typed = 0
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
  types(upTo: number): void {
    this.typed = upTo
  }
  /** The key that the terminal looks at next is typed and will interrupt programs. */
  get isInterruptNext(): boolean {
    return this.looked < this.typed && this.keys[this.looked] === (Key.INTERRUPT as number)
  }
  /** Whether a reader could have something at once. A reader that waits for more keys gets those that are there after a while. */
  get isReady(): boolean {
    return this.isWhole ? this.ends.length > 0 : this.held.length > 0
  }
  /** There are fewer keys than that. A line is enough, however short it is. */
  isShortOf(keys: number): boolean {
    return !this.isWhole && this.held.length < keys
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

  /** The terminal has looked at typed keys, or somebody has thrown some away. Answers with those keys. */
  look(change: Changed, fate: Fate): readonly number[] {
    const keys = this.keys.slice(this.looked, this.looked + change.by(Saw.RAW))
    this.looked += keys.length
    const letters = keys.filter(isInput)
    const added = change.by(Saw.EDIT)
    this.rules.always(
      INPUT,
      added === letters.length || this.isLeftOut(keys, added, fate),
      "typed letters are lost, or there are more than were typed",
      `${letters.length} letters and ${added} more to read, ${change.where}`,
    )
    this.add(letters.slice(0, Math.max(0, added)))
    if (added < 0) this.held.length = Math.max(0, this.held.length + added)
    if (change.now(Saw.READ) !== undefined) this.drop(change, fate.isAsked)
    this.fit(change)
    return keys
  }
  /** Keys that the terminal has not looked at go with it, and so does a line that has no end yet. */
  hangsUp(change: Changed): void {
    const [from, by] = [
      this.isWhole ? (this.ends.at(-1) ?? this.from) : this.end,
      change.by(Saw.EDIT),
    ]
    this.rules.always(
      INPUT,
      this.end + by === from && change.now(Saw.READ) === undefined,
      "the end of the terminal has thrown away more or less than the line that is being typed",
      change.where,
    )
    this.looked += change.by(Saw.RAW)
    this.held.length = Math.max(0, this.held.length + by)
  }
  /** Some of these letters are typed for nobody, because the next key throws all of them away. */
  private isLeftOut(keys: readonly number[], added: number, { hasRoomFor }: Fate): boolean {
    return added >= 0 && this.isInterruptNext && !hasRoomFor(keys)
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
