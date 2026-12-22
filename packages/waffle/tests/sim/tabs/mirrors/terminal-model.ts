import { GrantMode } from "./desk-protocol.ts"
import { Screen, Tape } from "./tape.ts"
import type { Tick } from "../../simulator.ts"
import type { Tab } from "../tab.ts"

/** The leading page's own user, as one who types into a terminal and has a size. */
export const LOCAL = Symbol("local")

/** One copy of a terminal that the leading page gave to a view. */
export class Copy {
  readonly screen: Screen
  /** Output sent and not yet returned as read. */
  outstanding = 0
  /** Input that arrived and was not yet acknowledged. */
  unacknowledged = 0
  /** When its reader had read all it was sent, though the terminal had put out more. */
  drainedAt: Tick | undefined

  constructor(
    readonly terminal: TerminalModel,
    readonly gen: number,
    readonly writable: boolean,
  ) {
    this.screen = new Screen(terminal.tape)
  }
}

type Party = Copy | typeof LOCAL

interface Typed {
  readonly copy: Copy
  readonly text: string
  taken: number
}

/** A shared terminal as it should be: who may use it, whose size it has, and what it takes next. */
export class TerminalModel {
  readonly tape: Tape
  private granted: GrantMode = GrantMode.NONE
  private closed = false
  private given: string | undefined
  /** The size it should have. */
  private due: string | undefined
  private readonly sizes = new Map<Party, string>()
  /** Who typed, latest first. */
  private typists: Party[] = [LOCAL]
  private queue: Typed[] = []

  constructor(
    readonly owner: Tab,
    title: string,
    window: number,
  ) {
    this.tape = new Tape(title, window)
  }

  /** What the views may do with it. */
  get mode(): GrantMode {
    return this.granted
  }

  grant(mode: GrantMode): void {
    this.granted = mode
  }

  get isClosed(): boolean {
    return this.closed
  }

  close(): void {
    this.closed = true
  }

  /** The size the terminal was last given. */
  get size(): string | undefined {
    return this.given
  }

  resized(size: string): void {
    this.given = size
  }

  get title(): string {
    return this.tape.title
  }

  /** The size of whoever typed last and is still there. */
  get dueSize(): string | undefined {
    return this.due
  }

  get hasInputWaiting(): boolean {
    return this.queue.length > 0
  }

  resizes(party: Party, size: string): void {
    this.sizes.set(party, size)
    this.settleSize()
  }

  private types(party: Party): void {
    this.typists = this.typists.filter((each) => each !== party)
    this.typists.unshift(party)
    this.settleSize()
  }

  private settleSize(): void {
    this.due = this.sizes.get(this.typists[0]!) ?? this.due
  }

  /** Input of `copy` arrived. */
  arrives(copy: Copy, text: string): void {
    this.queue.push({ copy, text, taken: 0 })
  }

  /** The copy is gone, and what it typed with it. */
  drop(copy: Copy): void {
    this.queue = this.queue.filter((typed) => typed.copy !== copy)
    this.typists = this.typists.filter((party) => party !== copy)
    this.sizes.delete(copy)
    this.settleSize()
  }

  takesLocal(): void {
    this.types(LOCAL)
  }

  /** The terminal took `text`. Answers what is wrong with that, and whether part of it stays. */
  takes(text: string): { readonly problem?: string; readonly isPart?: boolean } {
    const head = this.queue[0]
    if (!head) return { problem: "a terminal took input that no view may send now" }
    if (this.mode !== GrantMode.WRITE)
      return { problem: "a terminal took input though its views may only watch" }
    if (!head.text.startsWith(text, head.taken))
      return { problem: "a terminal took input other than what was typed next" }
    if (head.taken === 0) this.types(head.copy)
    head.taken += text.length
    if (head.taken === head.text.length) this.queue.shift()
    return { isPart: head.taken < head.text.length }
  }
}
