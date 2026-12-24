/** The leader's terminals in another tab, as long as that follows it. A tab whose leader grants none never loads this file. */
import { reportLater } from "../../../own/callbacks.ts"
import type { RemoteTerminal } from "../../../types/tabs.ts"
import type { Channel, ViewLinks } from "../surroundings.ts"
import {
  type FromLeader,
  type FromViewer,
  type Granted,
  LeaderSays,
  ViewerSays,
} from "./messages.ts"
import { Remote } from "./remote.ts"

/** While somebody looks at the tab, it has a channel to the leader, and a lock that says that it is still there. */
interface Line {
  readonly viewer: string
  readonly channel: Channel<FromViewer>
  readonly over: AbortController
  hasLock: boolean
  isAnswered: boolean
}

export class Watching {
  /** By the name that the leader has given them. */
  private readonly terminals = new Map<string, Remote>()
  private line: Line | undefined

  /** `ask` asks the leader to show its terminals. `onChange` gets all that there are now. */
  constructor(
    private readonly links: ViewLinks,
    private readonly newId: () => string,
    private readonly ask: (viewer: string) => void,
    private readonly onChange: (terminals: readonly RemoteTerminal[]) => void,
  ) {}
  /** Somebody looks at the tab, and the leader has terminals for it. */
  show(): void {
    const { line } = this
    if (!line) return this.open()
    // The leader may have forgotten the question, or never heard it.
    if (line.hasLock && !line.isAnswered) this.ask(line.viewer)
  }
  /** Until somebody looks again, nothing comes here, and this tab's sizes count for nothing. */
  hide(): void {
    this.line?.channel.post({ kind: ViewerSays.Gone })
    this.hangUp()
    for (const terminal of this.terminals.values()) terminal.pause()
  }
  end(): void {
    this.hide()
    this.endAll()
  }

  private open(): void {
    // Each time another name, because the leader may hear the question before it hears that the last one is over.
    const viewer = this.newId()
    const over = new AbortController()
    const channel = this.links.open<FromViewer>(viewer, (data) => this.hear(data as FromLeader))
    const line: Line = { viewer, channel, over, hasLock: false, isAnswered: false }
    this.line = line
    this.links.hold(viewer, over.signal).then(
      () => {
        if (this.line !== line) return
        line.hasLock = true
        this.ask(viewer)
      },
      (error: unknown) => {
        if (!over.signal.aborted) reportLater(error)
      },
    )
  }
  private hangUp(): void {
    this.line?.channel.close()
    this.line?.over.abort()
    this.line = undefined
  }
  private readonly say = (message: FromViewer): void => this.line?.channel.post(message)

  private hear(message: FromLeader): void {
    if (message.kind === LeaderSays.Terminals) return this.have(message.terminals)
    if (message.kind === LeaderSays.Over) {
      this.hangUp()
      return this.endAll()
    }
    const terminal = Array.from(this.terminals.values()).find(({ copy }) => copy === message.copy)
    if (!terminal) return
    if (message.kind === LeaderSays.Output) terminal.take(message)
    else if (message.kind === LeaderSays.Typed) terminal.typed(message.count)
    else {
      terminal.finish(message)
      this.forget(terminal)
    }
  }
  /** One that was here before somebody looked away goes on. */
  private have(granted: readonly Granted[]): void {
    if (this.line) this.line.isAnswered = true
    const before = Array.from(this.terminals.values())
    this.terminals.clear()
    for (const one of granted) {
      const old = before.find((terminal) => isSame(terminal, one))
      const terminal = old ?? this.make(one)
      this.terminals.set(one.id, terminal)
      if (terminal.copy === undefined) terminal.resume(one.copy)
    }
    const now = Array.from(this.terminals.values())
    for (const terminal of before) if (!now.includes(terminal)) terminal.end()
    const isUnchanged = now.length === before.length && now.every((one, at) => one === before[at])
    if (!isUnchanged) this.onChange(now)
  }
  private make(granted: Granted): Remote {
    const terminal: Remote = new Remote(granted, this.say, () => this.forget(terminal))
    return terminal
  }
  private forget(terminal: Remote): void {
    if (this.terminals.get(terminal.id) !== terminal) return
    this.terminals.delete(terminal.id)
    this.onChange(Array.from(this.terminals.values()))
  }
  private endAll(): void {
    const all = Array.from(this.terminals.values())
    this.terminals.clear()
    for (const terminal of all) terminal.end()
    if (all.length > 0) this.onChange([])
  }
}

const isSame = (terminal: Remote, { id, copy, isWritable }: Granted): boolean =>
  terminal.id === id &&
  terminal.readOnly === !isWritable &&
  (terminal.copy === undefined || terminal.copy === copy)
