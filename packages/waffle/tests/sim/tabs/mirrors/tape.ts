/** What a screen did wrong. */
export const ScreenFault = {
  /** Output that does not go on where the screen was. */
  GAP: "a screen missed output and was not reset",
  /** A reset, though the screen had shown everything. */
  NEEDLESS_RESET: "a screen was reset again though it had missed nothing",
  /** A reset that shows something else than the end of the output. */
  WRONG_RESET: "a reset showed something else than the recent output",
} as const
export type ScreenFault = (typeof ScreenFault)[keyof typeof ScreenFault]

const LINE_TOKENS = 5

/**
 * Everything one terminal put out. It is ASCII, made of counted tokens, so that a character is a
 * byte and any part of it tells where it belongs.
 */
export class Tape {
  private text = ""
  /** Where each chunk ends. The terminal's one reader takes them whole. */
  private readonly ends: number[] = [0]
  private tokens = 0

  constructor(
    readonly title: string,
    /** The size of the scrollback, which is also the most a view may hold unread. */
    readonly window: number,
  ) {}

  get length(): number {
    return this.text.length
  }

  /** The next `tokens` tokens of output, as one chunk, with or without line ends. */
  record(tokens: number, hasLines: boolean): string {
    const chunk = Array.from({ length: tokens }, () => {
      this.tokens += 1
      return `${this.tokens}${hasLines && this.tokens % LINE_TOKENS === 0 ? "\n" : " "}`
    }).join("")
    this.text += chunk
    this.ends.push(this.text.length)
    return chunk
  }

  slice(from: number, to: number): string {
    return this.text.slice(from, to)
  }

  /** The first chunk end from `from` on at which `matches` holds. */
  endFrom(from: number, matches: (end: number) => boolean): number | undefined {
    return this.ends.find((end) => end >= from && matches(end))
  }

  /** What a reset shows once the reader has come to `end`: the scrollback, from a whole line on. */
  snapshotAt(end: number): string {
    const from = Math.max(0, end - this.window)
    const kept = this.text.slice(from, end)
    if (from === 0) return kept
    const feed = kept.indexOf("\n")
    return feed < 0 ? "" : kept.slice(feed + 1)
  }
}

/** One copy of a terminal's screen, held against the tape. */
export class Screen {
  /** So much of the tape was shown, or replaced by a reset. */
  private at = 0
  private isReset = false
  /** The last thing it got was an empty reset. More output may have passed since without a word. */
  private isBlank = false

  constructor(readonly tape: Tape) {}

  /** It had its first screen. */
  get started(): boolean {
    return this.isReset
  }

  /** It shows all there is. */
  get isCurrent(): boolean {
    const { tape } = this
    if (!this.isReset) return false
    return this.at === tape.length || (this.isBlank && tape.snapshotAt(tape.length) === "")
  }

  reset(snapshot: string): ScreenFault | undefined {
    const { tape } = this
    const isFirst = !this.isReset
    const from = isFirst ? 0 : this.at + 1
    const end = tape.endFrom(from, (each) => tape.snapshotAt(each) === snapshot)
    if (end === undefined)
      return tape.snapshotAt(this.at) === snapshot
        ? ScreenFault.NEEDLESS_RESET
        : ScreenFault.WRONG_RESET
    this.isReset = true
    this.isBlank = snapshot === ""
    this.at = end
    return undefined
  }

  output(text: string): ScreenFault | undefined {
    const { tape } = this
    const goesOn = (at: number) => tape.slice(at, at + text.length) === text
    const from = this.isBlank
      ? tape.endFrom(this.at, (each) => tape.snapshotAt(each) === "" && goesOn(each))
      : this.at
    if (from === undefined || !goesOn(from)) return ScreenFault.GAP
    this.at = from + text.length
    this.isBlank = false
    return undefined
  }
}
