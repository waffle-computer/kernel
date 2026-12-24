/** A shell of one tab that others show as well, for the suite `page-tabs`. */
import { shareTerminal } from "../../../../../../kernel/page/api/tabs.ts"
import type { RemoteTerminal, WorkspacePresence } from "../../../../../../kernel/page/types/tabs.ts"
import type {
  BootedTerminal,
  RuntimeTerminal,
} from "../../../../../../kernel/page/types/terminals.ts"
import type { Runtime } from "../../../../../../runtime.ts"
import { DASH, ENV } from "../../case.ts"
import { until } from "../../life/tools.ts"

const PROMPT = "@> "
/** `ESC c`: the screen starts anew. */
const RESET = "\x1bc"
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

  constructor(readonly terminal: Pick<RemoteTerminal, "output" | "write" | "writable" | "resize">) {
    void this.look()
  }
  private async look(): Promise<void> {
    const decoder = new TextDecoder()
    const reader = this.terminal.output.getReader()
    for (let { value } = await reader.read(); value; { value } = await reader.read()) {
      this.show(decoder.decode(value, { stream: true }))
      this.wake()
    }
    this.isOver = true
    this.wake()
  }
  private show(text: string): void {
    if (!text.startsWith(RESET)) return void (this.text += text)
    this.resets++
    this.from = 0
    this.text = text.slice(RESET.length)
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
/** `boot()` gives such terminals. One that a page opens itself has no such end. */
const asBooted = (terminal: RuntimeTerminal): BootedTerminal => ({
  ...terminal,
  ready: Promise.resolve({ slavePath: "", generation: 0 }),
  closeAndDrain: async () => terminal.close(),
})

/** What the page does with terminals. It has one at a time. */
export function terminalsIn(
  presence: () => WorkspacePresence,
  live: () => Promise<Runtime>,
): TerminalsInPage {
  let glass: Glass | undefined
  const shown = (): Glass => {
    if (!glass) throw new Error("this tab shows no terminal")
    return glass
  }
  return {
    async openShell() {
      const runtime = await live()
      const terminal = runtime.openTerminal({ cols: 80, rows: 24 })
      runtime.spawn(DASH, ["-i"], { terminal, env: { ...ENV, PS1: PROMPT } })
      const shared = shareTerminal(asBooted(terminal))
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
  openShell(): Promise<void>
  /** The leader's. */
  showShell(): Promise<void>
  typeText(text: string): Promise<void>
  sees(text: string): Promise<string>
  resize(cols: number, rows: number): void
  shown(): Shown
  terminals(): number
}
