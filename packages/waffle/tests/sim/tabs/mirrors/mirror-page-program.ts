import { shareTerminal } from "../../../../vfs/ownership/terminal-share.js"
import type { ViewGrants } from "../../../../vfs/ownership/view-registry.js"
import type { RemoteTerminal, RuntimeView, SharedTerminal } from "../../../../vfs/public/types.js"
import { join as joinPresence, lease, type PageSetup } from "../page-program.js"
import { GrantMode, type DeskWatch, type ReaderWatch } from "./desk-protocol.js"
import { DeskTerminal } from "./desk-terminal.js"

export { leave, seen } from "../page-program.js"

const encoder = new TextEncoder()
const decoder = new TextDecoder()

interface Shared {
  readonly terminal: DeskTerminal
  readonly shared: SharedTerminal
  mode: GrantMode
}

let desk: DeskWatch
/** The terminals this page opened, by title. */
const terminals = new Map<string, Shared>()

function grants(): ViewGrants {
  const granted = Array.from(terminals.values()).filter(({ mode }) => mode !== GrantMode.NONE)
  return {
    terminals: granted.map(({ shared, mode }) => ({
      terminal: shared,
      writable: mode === GrantMode.WRITE,
    })),
  }
}

/** Take part in the workspace's presence, and share the page's terminals while it leads. */
export function join(setup: PageSetup): void {
  if (!setup.desk) throw new Error("A page with terminals needs someone to watch them")
  desk = setup.desk
  joinPresence(setup, { grants, follow })
}

/** Read the leading page's own copy of the terminal, as its screen would. */
async function drain(stream: ReadableStream<Uint8Array>): Promise<void> {
  const reader = stream.getReader()
  for (;;) if ((await reader.read()).done) return
}

export function openTerminal(title: string, scrollbackBytes: number, hasScreen: boolean): void {
  const terminal = new DeskTerminal(title, desk)
  const shared = shareTerminal(terminal, { title, scrollbackBytes })
  terminals.set(title, { terminal, shared, mode: GrantMode.NONE })
  if (hasScreen) void drain(shared.local.output)
  else void shared.local.output.cancel()
}

export function emit(title: string, text: string): void {
  terminals.get(title)?.terminal.emit(text)
}

export function closeTerminal(title: string): void {
  terminals.get(title)?.terminal.close()
}

/** The program behind the terminal reads `bytes` more. */
export function giveRoom(title: string, bytes: number): void {
  terminals.get(title)?.terminal.open(bytes)
}

export function grant(title: string, mode: GrantMode): void {
  const entry = terminals.get(title)
  if (!entry) return
  entry.mode = mode
  desk.granted(title, mode)
  lease()?.serve(grants)
}

export function typeLocally(title: string, text: string): void {
  const entry = terminals.get(title)
  entry?.terminal.locally(() => entry.shared.local.write(encoder.encode(text)))
}

export function resizeLocally(title: string, cols: number, rows: number): void {
  terminals.get(title)?.shared.local.resize(cols, rows)
}

/** One terminal of the leading page as this page shows it. */
class Pane {
  private resume: (() => void) | undefined
  private isPaused = false
  private slowMs = 0
  private typing: Promise<void> = Promise.resolve()
  /** So many texts are not sent yet. */
  private unsent = 0

  constructor(
    readonly terminal: RemoteTerminal,
    private readonly watch: ReaderWatch,
  ) {
    void this.read()
  }

  private async read(): Promise<void> {
    const reader = this.terminal.output.getReader()
    for (;;) {
      await this.ready()
      const { done, value } = await reader.read()
      if (done) return this.watch.ended()
      this.watch.read(decoder.decode(value))
    }
  }

  /** Until the page wants to read on. */
  private async ready(): Promise<void> {
    if (this.slowMs > 0) await new Promise((resolve) => setTimeout(resolve, this.slowMs))
    if (this.isPaused) await new Promise<void>((resolve) => (this.resume = resolve))
  }

  pause(): void {
    this.isPaused = true
  }

  goOn(slowMs: number): void {
    this.isPaused = false
    this.slowMs = slowMs
    this.resume?.()
  }

  /** Type `text` after all that was typed before, as fast as the terminal takes it. */
  type(text: string): void {
    this.unsent += 1
    this.typing = this.typing.then(async () => {
      await this.send(encoder.encode(text))
      this.unsent -= 1
    })
  }

  get isTyping(): boolean {
    return this.unsent > 0
  }

  private async send(bytes: Uint8Array): Promise<void> {
    let sent = 0
    while (sent < bytes.length) {
      sent += this.terminal.write(bytes.subarray(sent))
      if (sent === bytes.length) return
      const isOpen = await this.terminal.writable().then(
        () => true,
        () => false,
      )
      if (!isOpen) return
    }
  }
}

let followed: RuntimeView | undefined
let panes: Pane[] = []

function show(shown: readonly RemoteTerminal[]): void {
  const known = new Map(panes.map((pane) => [pane.terminal, pane]))
  panes = shown.map(
    (terminal) => known.get(terminal) ?? new Pane(terminal, desk.shown(terminal.title)),
  )
}

function follow(view: RuntimeView | undefined): void {
  if (view === followed) return
  if (followed) followed.onTerminalsChange = undefined
  followed = view
  show(view?.terminals ?? [])
  if (view) view.onTerminalsChange = show
}

const paneOf = (title: string): Pane | undefined =>
  panes.find(({ terminal }) => terminal.title === title)

export function type(title: string, text: string): void {
  paneOf(title)?.type(text)
}

export function resize(title: string, cols: number, rows: number): void {
  paneOf(title)?.terminal.resize(cols, rows)
}

export function pauseReader(title: string): void {
  paneOf(title)?.pause()
}

/** Read on, with a pause of `slowMs` before each chunk. */
export function resumeReaders(slowMs: number): void {
  for (const pane of panes) pane.goOn(slowMs)
}

export function detach(title: string): void {
  paneOf(title)?.terminal.close()
}

/** The user closes everything this page shows of the leading one. */
export function disconnect(): void {
  followed?.disconnect()
}

/** Whether something typed here still waits for room at the leading page. */
export function isTyping(): boolean {
  return panes.some((pane) => pane.isTyping)
}
