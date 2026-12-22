import { PresenceRole } from "../../../../vfs/ownership/presence.ts"
import {
  ViewMessageKind,
  type LeaderMessage,
  type ViewerMessage,
} from "../../../../vfs/ownership/view-protocol.ts"
import type { Actor } from "../../simulator.ts"
import type { PageSetup } from "../page-program.ts"
import type { Tab } from "../tab.ts"
import { TabsSite } from "../tabs-site.ts"
import { GrantMode, type DeskWatch, type ReaderWatch } from "./desk-protocol.ts"
import type * as mirrorProgram from "./mirror-page-program.ts"
import { MirrorRules } from "./mirror-rules.ts"
import { Screen } from "./tape.ts"
import { LOCAL, TerminalModel } from "./terminal-model.ts"

type MirrorPage = typeof mirrorProgram

/** What a follower's page shows of one terminal. */
interface Pane {
  readonly tab: Tab
  readonly terminal: TerminalModel
  readonly screen: Screen
  isOpen: boolean
}

export interface TerminalKind {
  /** The size of its scrollback. */
  readonly window: number
  /** The leading page reads it itself, or leaves that to the views. */
  readonly hasScreen: boolean
  /** How much its program reads of what is typed, before it stops. */
  readonly room: number
}

const FROM_VIEWER: ReadonlySet<unknown> = new Set([
  ViewMessageKind.Ready,
  ViewMessageKind.Input,
  ViewMessageKind.Resize,
  ViewMessageKind.Credit,
  ViewMessageKind.Detach,
])

const isFromViewer = (message: LeaderMessage | ViewerMessage): message is ViewerMessage =>
  FROM_VIEWER.has(message.kind)

/** A site whose leading page shares its terminals with the pages that follow it. */
export class MirrorsSite extends TabsSite {
  readonly mirrors = new MirrorRules(this.world)
  private readonly panes: Pane[] = []
  private opened = 0
  private typed = 0

  get leader(): Tab | undefined {
    return this.live.find((tab) => tab.leads)
  }

  /** The terminals of the page that leads. */
  get shared(): readonly TerminalModel[] {
    const { leader } = this
    return Array.from(this.mirrors.terminals.values()).filter(
      (terminal) => terminal.owner === leader && !terminal.isClosed,
    )
  }

  /** The panes on the screen, whoever is their tab. */
  get shown(): readonly Pane[] {
    return this.panes.filter((pane) => pane.isOpen && pane.tab.alive)
  }

  override async pause(ms: number): Promise<void> {
    await super.pause(ms)
    this.mirrors.look()
  }

  /** Run `task` in the tab's page, which has terminals. */
  private use(tab: Tab, label: string, task: (program: MirrorPage) => void): void {
    void this.ask(tab, label, (program) => task(program as MirrorPage))
  }

  protected override setup(tab: Tab): PageSetup {
    return { ...super.setup(tab), desk: this.desk(tab) }
  }

  private desk(tab: Tab): DeskWatch {
    const { mirrors } = this
    const terminal = (title: string) => mirrors.terminals.get(title)!
    return {
      granted: (title, mode) => {
        terminal(title).grant(mode)
      },
      accepted: (title, text, isLocal) => mirrors.accepted(title, text, isLocal),
      resized: (title, cols, rows) => {
        terminal(title).resized(`${cols}x${rows}`)
      },
      shown: (title) => this.addPane(tab, terminal(title)),
    }
  }

  private addPane(tab: Tab, terminal: TerminalModel): ReaderWatch {
    const pane: Pane = { tab, terminal, screen: new Screen(terminal.tape), isOpen: true }
    this.panes.push(pane)
    const ended = () => {
      pane.isOpen = false
    }
    return { ...this.mirrors.reader(terminal, pane.screen, tab.page.name), ended }
  }

  protected override viewSends(tab: Tab, channel: string, message: unknown): void {
    const sent = message as LeaderMessage | ViewerMessage
    if (!isFromViewer(sent)) this.mirrors.sends(tab, channel, sent)
  }

  protected override viewHears(tab: Tab, channel: string, message: unknown): void {
    const heard = message as LeaderMessage | ViewerMessage
    if (isFromViewer(heard)) this.mirrors.hears(tab, channel, heard)
  }

  protected override viewCloses(tab: Tab, channel: string): void {
    this.mirrors.closes(tab, channel)
  }

  /** The page that leads opens a terminal and shares it. */
  openTerminal(tab: Tab, { window, hasScreen, room }: TerminalKind): void {
    this.opened += 1
    const title = `${tab.page.name}/t${this.opened}`
    this.mirrors.terminals.set(title, new TerminalModel(tab, title, window))
    this.use(tab, "open-terminal", (program) => {
      program.openTerminal(title, window, hasScreen)
      program.giveRoom(title, room)
      program.grant(title, GrantMode.WRITE)
    })
  }

  closeTerminal(terminal: TerminalModel): void {
    this.use(terminal.owner, "close-terminal", (program) => {
      terminal.close()
      program.closeTerminal(terminal.title)
    })
  }

  emit(terminal: TerminalModel, tokens: number, hasLines: boolean): void {
    this.use(terminal.owner, "emit", (program) => {
      if (!terminal.isClosed) program.emit(terminal.title, terminal.tape.record(tokens, hasLines))
    })
  }

  giveRoom(terminal: TerminalModel, bytes: number): void {
    this.use(terminal.owner, "room", (program) => program.giveRoom(terminal.title, bytes))
  }

  grant(terminal: TerminalModel, modes: readonly GrantMode[]): void {
    this.use(terminal.owner, "grant", (program) => {
      for (const mode of modes) program.grant(terminal.title, mode)
    })
  }

  typeLocally(terminal: TerminalModel): void {
    this.use(terminal.owner, "type-locally", (program) => {
      if (!terminal.isClosed) program.typeLocally(terminal.title, "local;")
    })
  }

  resizeLocally(terminal: TerminalModel, cols: number): void {
    this.use(terminal.owner, "resize-locally", (program) => {
      terminal.resizes(LOCAL, `${cols}x24`)
      program.resizeLocally(terminal.title, cols, 24)
    })
  }

  /** The user types about `bytes` into the pane. */
  type({ tab, terminal }: Pane, bytes: number): void {
    this.typed += 1
    const token = `${this.typed};`
    const text = token.repeat(Math.ceil(bytes / token.length))
    this.use(tab, "type", (program) => program.type(terminal.title, text))
  }

  resize({ tab, terminal }: Pane, cols: number): void {
    this.use(tab, "resize", (program) => program.resize(terminal.title, cols, 24))
  }

  pauseReader({ tab, terminal }: Pane): void {
    this.use(tab, "pause", (program) => program.pauseReader(terminal.title))
  }

  resumeReaders(tab: Tab, slowMs: number): void {
    this.use(tab, "resume", (program) => program.resumeReaders(slowMs))
  }

  detach({ tab, terminal }: Pane): void {
    this.use(tab, "detach", (program) => program.detach(terminal.title))
  }

  disconnect(tab: Tab): void {
    this.use(tab, "disconnect", (program) => {
      tab.stopsViewing()
      program.disconnect()
    })
  }

  /** Why a visible page that follows does not show what it should, in words that name no page. */
  behind(): string | undefined {
    if (this.shared.some((terminal) => terminal.hasInputWaiting))
      return "input never reached its terminal"
    for (const tab of this.live) {
      const problem = this.behindIn(tab)
      if (problem) return problem
    }
    return undefined
  }

  private behindIn(tab: Tab): string | undefined {
    if (tab.state.role !== PresenceRole.Follower || !tab.visible || !tab.views) return undefined
    const page = tab.page as Actor<MirrorPage>
    if (page.program.isTyping()) return "a page still waits to send what was typed"
    const panes = this.shown.filter((pane) => pane.tab === tab)
    for (const terminal of this.shared) {
      // An older one may still read what it had when the terminal went.
      const pane = panes.findLast((each) => each.terminal === terminal)
      if (!pane) return "a page does not show a terminal it may use"
      if (!pane.screen.isCurrent) return "a page does not show the latest output"
    }
    return undefined
  }

  /** Which panes there are, for the report of one that stays behind. */
  describePanes(): string {
    return this.shown
      .map(({ tab, terminal, screen }) => {
        const state = screen.isCurrent ? "current" : "behind"
        return `${tab.page.name} shows ${terminal.title}, ${state}`
      })
      .join("; ")
  }
}
