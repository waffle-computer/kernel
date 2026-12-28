/** A tiny emulator for one full-screen session. Only the leader sees the initial mode switches. */
import { shareTerminal } from "../../../../../../kernel/page/api/tabs.ts"
import type { TerminalFrame } from "../../../../../../kernel/page/types/tabs.ts"
import { bytesOf, PlayedTerminal } from "./synthetic.ts"

export const FORMAT = "screen-fixture"
const MARK = "ordinary"
const PROMPT = "prompt> "
const ENTER = "\x1b[?1049h"
const LEAVE = "\x1b[?1049l"
const BLACK = "\x1b[40m"
const MODES = ["\x1b[?25l", "\x1b[?1000h", "\x1b[?1h", "\x1b[?2004h", "\x1b[2;20r"]
export const FINAL = LEAVE + PROMPT
export const CLEAR_BLACK = "\x1b[2J"
export const FULL = (bytes: number) =>
  MARK + ENTER + MODES.join("") + BLACK + ".".repeat(bytes) + "\nframe"
const empty = () => ({
  saved: "",
  alternate: false,
  black: false,
  modes: [] as string[],
  prompts: 0,
})
const decoder = new TextDecoder()

export class Screen {
  at = 0
  shown = empty()
  write(bytes: Uint8Array): void {
    this.at += bytes.length
    const text = decoder.decode(bytes)
    if (text.includes(MARK)) this.shown.saved = MARK
    if (text.includes(ENTER)) this.shown.alternate = true
    for (const mode of MODES) if (text.includes(mode)) this.shown.modes.push(mode)
    if (text.includes(BLACK)) this.shown.black = true
    if (text.includes(LEAVE) && this.shown.alternate)
      this.shown = { ...empty(), saved: this.shown.saved }
    this.shown.prompts += text.split(PROMPT).length - 1
  }
  async read(reader: ReadableStreamDefaultReader<TerminalFrame>): Promise<string> {
    const { value } = await reader.read()
    if (!value) throw new Error("screen ended early")
    if (value.isCut) this.shown = empty()
    if (value.state) this.shown = JSON.parse(decoder.decode(value.state))
    this.at = value.at
    this.write(value.bytes)
    return JSON.stringify(this.shown)
  }
}

export class Session {
  readonly terminal = new PlayedTerminal()
  readonly screen = new Screen()
  readonly shared = shareTerminal(this.terminal, {
    checkpoint: {
      format: FORMAT,
      capture: () => ({
        state: bytesOf(JSON.stringify(this.screen.shown)),
        at: this.screen.at,
        cols: 80,
        rows: 24,
        generation: 1,
      }),
    },
  })
  private readonly reader = this.shared.local.output.getReader()
  constructor() {
    this.shared.local.resize(80, 24)
  }
  async print(text: string): Promise<string> {
    this.terminal.print(text)
    const { value } = await this.reader.read()
    if (!value) throw new Error("local output ended")
    this.screen.write(value)
    return JSON.stringify(this.screen.shown)
  }
}
