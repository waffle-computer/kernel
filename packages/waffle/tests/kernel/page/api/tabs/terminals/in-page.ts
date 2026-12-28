/** A shell of one tab that others show as well, for the suite `page-tabs`. */
import { shareTerminal } from "../../../../../../kernel/page/api/tabs.ts"
import type {
  RemoteTerminal,
  SharedTerminalLocal,
  TerminalFrame,
  WorkspacePresence,
} from "../../../../../../kernel/page/types/tabs.ts"
import type { Runtime } from "../../../../../../runtime.ts"
import { Errno, VfsErrnoError } from "../../../../../../vfs/errno.ts"
import { FIRST } from "../../boot/tools.ts"
import { ENV } from "../../case.ts"
import { until } from "../../life/tools.ts"

import { Screen, Session, FULL, FINAL, CLEAR_BLACK } from "./screen.ts"

const PROMPT = "@> "
const encoder = new TextEncoder()

export interface Shown {
  /** Everything since the screen has last started anew. */
  readonly text: string
  /** How often that was. */
  readonly resets: number
  readonly isOver: boolean
}
/** Somebody who looks at a terminal and types into it. */
class Glass {
  text = ""
  resets = 0
  isOver = false
  /** What `sees` has not gone past yet starts here. */
  private from = 0
  private news = Promise.withResolvers<void>()

  constructor(readonly terminal: RemoteTerminal | SharedTerminalLocal) {
    void this.look().catch((error: unknown) => {
      if (!("readOnly" in terminal) || !(error instanceof VfsErrnoError)) throw error
      if (error.errno !== Errno.EACCES && error.errno !== Errno.EPIPE) throw error
      this.isOver = true
      this.wake()
    })
  }
  private async look(): Promise<void> {
    const decoder = new TextDecoder()
    const reader = this.terminal.output.getReader()
    for (let { value } = await reader.read(); value; { value } = await reader.read()) {
      const bytes = value instanceof Uint8Array ? value : value.bytes
      if (!(value instanceof Uint8Array) && value.isCut) {
        this.resets++
        this.from = 0
        this.text = ""
        decoder.decode()
      }
      this.text += decoder.decode(bytes, { stream: true })
      this.wake()
    }
    this.isOver = true
    this.wake()
  }
  private wake(): void {
    this.news.resolve()
    this.news = Promise.withResolvers()
  }
  /** Everything up to `wanted`, from what it has seen before on. */
  async sees(wanted: string): Promise<string> {
    let at = this.text.indexOf(wanted, this.from)
    while (at < 0) {
      if (this.isOver) throw new Error(`it ends with ${JSON.stringify(this.text.slice(-200))}`)
      await this.news.promise
      at = this.text.indexOf(wanted, this.from)
    }
    const { from } = this
    this.from = at + wanted.length
    return this.text.slice(from, this.from)
  }
  async type(text: string): Promise<void> {
    const bytes = encoder.encode(text)
    for (let at = 0; at < bytes.length;) {
      at += this.terminal.write(bytes.subarray(at))
      if (at < bytes.length) await this.terminal.writable()
    }
  }
}

/** What the page does with terminals. It has one at a time. */
export function terminalsIn(
  presence: () => WorkspacePresence,
  live: () => Promise<Runtime>,
): TerminalsInPage {
  let session: Session
  let reader: ReadableStreamDefaultReader<TerminalFrame>
  const screen = new Screen()
  let glass: Glass | undefined
  const shown = (): Glass => {
    if (!glass) throw new Error("this tab shows no terminal")
    return glass
  }
  return {
    openScreen() {
      session = new Session()
      presence().lease!.serve(() => ({ terminals: [{ terminal: session.shared, writable: true }] }))
    },
    async readScreen() {
      await until(() => presence().view?.terminals.length === 1)
      reader ??= presence().view!.terminals[0]!.output.getReader()
      return screen.read(reader)
    },
    fillScreen: (bytes) => session.print(FULL(bytes)),
    clearScreen: () => session.print(CLEAR_BLACK),
    exitScreen: () => session.print(FINAL),
    async openShell() {
      const runtime = await live()
      const { console } = await runtime.boot(FIRST, {
        args: ["shell"],
        env: { ...ENV, PS1: PROMPT },
        console: { cols: 80, rows: 24 },
      })
      const shared = shareTerminal(console)
      // Every screen says its size when it begins. This page gets it back when another tab goes.
      shared.local.resize(80, 24)
      glass = new Glass(shared.local)
      presence().lease!.serve(() => ({ terminals: [{ terminal: shared, writable: true }] }))
      await glass.sees(PROMPT)
    },
    async showShell() {
      await until(() => presence().view?.terminals.length === 1)
      const [terminal] = presence().view?.terminals ?? []
      if (!terminal) throw new Error("the leader has granted no terminal")
      glass = new Glass(terminal)
    },
    typeText: (text) => shown().type(text),
    sees: (text) => shown().sees(text),
    resize: (cols, rows) => shown().terminal.resize(cols, rows),
    shown() {
      const { text, resets, isOver } = shown()
      return { text, resets, isOver }
    },
    terminals: () => presence().view?.terminals.length ?? 0,
  }
}
export interface TerminalsInPage {
  openScreen(): void
  readScreen(): Promise<string>
  fillScreen(bytes: number): Promise<string>
  clearScreen(): Promise<string>
  exitScreen(): Promise<string>
  openShell(): Promise<void>
  /** The leader's. */
  showShell(): Promise<void>
  typeText(text: string): Promise<void>
  sees(text: string): Promise<string>
  resize(cols: number, rows: number): void
  shown(): Shown
  terminals(): number
}
