/** Talks to a program on a terminal, as a person would: types, and waits until something is on the screen. */
/** What a person has in front of them, here or on main. */
export interface Glass {
  type(bytes: Uint8Array): void
  resize(rows: number, columns: number): void
  close(): void
}
const LONGEST_MS = 8_000
const encoder = new TextEncoder()

export class Talk {
  text = ""
  /** How much of `text` has been looked at. */
  private at = 0
  private changed = (): void => {}
  private readonly decoder = new TextDecoder()
  screen!: Glass

  readonly onOutput = (bytes: Uint8Array): void => {
    this.text += this.decoder.decode(bytes, { stream: true })
    this.changed()
  }
  type(text: string): void {
    this.screen.type(encoder.encode(text))
  }
  /** What came between the last thing that was seen and `wanted`. */
  async see(wanted: string, limitMs = LONGEST_MS): Promise<string> {
    let found = this.text.indexOf(wanted, this.at)
    if (found < 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.changed = () => {}
          reject(new Error(`waited for ${JSON.stringify(wanted)}, saw ${JSON.stringify(this.text.slice(this.at).slice(-400))} after ${JSON.stringify(this.text.slice(0, this.at).slice(-600))}`))
        }, limitMs)
        this.changed = () => {
          found = this.text.indexOf(wanted, this.at)
          if (found < 0) return
          clearTimeout(timer)
          this.changed = () => {}
          resolve()
        }
      })
    }
    const before = this.text.slice(this.at, found)
    this.at = found + wanted.length
    return before
  }
  /** Types a line and answers what the command printed before the next prompt. */
  async command(line: string, prompt = PROMPT): Promise<string> {
    this.type(`${line}\n`)
    await this.see("\n")
    return this.see(prompt)
  }
}
export const PROMPT = "@> "
