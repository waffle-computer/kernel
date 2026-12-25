/** Talks to a program on a terminal as a person would: types, and waits until something is on the screen. */
import { PROMPT, type Terminal } from "../../programs/case.ts"

/** The other end of a terminal. */
export interface Screen {
  type(bytes: Uint8Array): void
  resize(rows: number, columns: number): void
  close(): void
}
/** Only what never comes takes so long, also on a computer that has too much to do. */
const LONGEST_MS = 60_000
const SHOWN = 500
const encoder = new TextEncoder()

export class Talk implements Terminal {
  screen!: Screen
  /** Settles with the program's status. */
  exit!: Promise<number>
  private text = ""
  /** How much of `text` has been looked at. */
  private at = 0
  private changed = (): void => {}
  private readonly decoder = new TextDecoder()
  private readonly end: number
  /** No limit arrives as null from outside a page. */
  constructor(limitMs?: number | null) {
    this.end = performance.now() + (limitMs ?? Infinity)
  }
  private atMost(limitMs: number): number {
    return Math.max(0, Math.min(limitMs, this.end - performance.now()))
  }

  readonly onOutput = (bytes: Uint8Array): void => {
    this.text += this.decoder.decode(bytes, { stream: true })
    this.changed()
  }
  async type(text: string): Promise<void> {
    this.screen.type(encoder.encode(text))
  }
  async see(wanted: string, limitMs = LONGEST_MS): Promise<string> {
    if (!this.text.includes(wanted, this.at)) await this.arrival(wanted, limitMs)
    const found = this.text.indexOf(wanted, this.at)
    const before = this.text.slice(this.at, found)
    this.at = found + wanted.length
    return before
  }
  async command(line: string): Promise<string> {
    await this.type(`${line}\n`)
    await this.see("\n")
    return this.see(PROMPT)
  }
  async resize(rows: number, columns: number): Promise<void> {
    this.screen.resize(rows, columns)
  }
  async close(): Promise<void> {
    this.screen.close()
  }
  async ended(limitMs = LONGEST_MS): Promise<number> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<never>((_, reject) => {
      const say = () => reject(new Error(`it did not end. ${this.shown()}`))
      timer = setTimeout(say, this.atMost(limitMs))
    })
    return Promise.race([this.exit, late]).finally(() => clearTimeout(timer))
  }
  private arrival(wanted: string, limitMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.changed = () => {}
        reject(new Error(`expected ${JSON.stringify(wanted)} on the screen. ${this.shown()}`))
      }, this.atMost(limitMs))
      this.changed = () => {
        if (!this.text.includes(wanted, this.at)) return
        clearTimeout(timer)
        this.changed = () => {}
        resolve()
      }
    })
  }
  private shown(): string {
    const seen = JSON.stringify(this.text.slice(0, this.at).slice(-SHOWN))
    return `New: ${JSON.stringify(this.text.slice(this.at).slice(-SHOWN))}, after ${seen}`
  }
}
