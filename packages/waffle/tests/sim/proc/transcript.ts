import { READY, SIGNALED } from "./program-words.ts"
import { SleepCheck } from "./sleep-checks.ts"

/** What the program answered so far. */
export interface Said {
  /** The lines it answered, in order. */
  readonly lines: readonly string[]
  /** How many times it handled a signal. */
  readonly signals: number
}

interface Violation {
  readonly check: string
  readonly cause: string
  readonly detail: string
}

/** All that the user did, which is what the program has to have answered. */
export class Transcript {
  readonly typed: string[] = []
  private signals = 0
  private words = 0

  /** How many signals the user sent. */
  get sent(): number {
    return this.signals
  }

  signalSent(): void {
    this.signals += 1
  }

  nextWord(): string {
    this.words += 1
    return `word${this.words}`
  }

  read(shown: string): { readonly said: Said; readonly violation?: Violation } {
    const answers = Array.from(shown.matchAll(/<([^|>]*)\|(\d+)\|(\d+)>/g), ([, line, count]) => ({
      line: line!,
      count: Number(count),
    }))
    const signals = answers.filter(({ line }) => line === SIGNALED)
    const lines = answers.filter(({ line }) => line !== SIGNALED)
    const said = { lines: lines.map(({ line }) => line), signals: signals.length }
    const wrong = (check: string, cause: string) => ({
      said,
      violation: {
        check,
        cause,
        detail: JSON.stringify({ typed: this.typed, sent: this.sent, shown }),
      },
    })
    const expected = [READY].concat(this.typed)
    if (lines.some(({ line }, index) => line !== expected[index]))
      return wrong(SleepCheck.LINES, "the program read other lines than were typed")
    if (lines.some(({ count }, index) => count !== index))
      return wrong(SleepCheck.LINES, "the program forgot how many lines it had read")
    if (signals.some(({ count }, index) => count !== index + 1))
      return wrong(SleepCheck.SIGNALS, "the program forgot how many signals it had handled")
    if (signals.length > this.sent)
      return wrong(SleepCheck.SIGNALS, "the program handled more signals than were sent")
    return { said }
  }
}
