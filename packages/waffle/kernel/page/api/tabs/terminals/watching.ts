/** The leader's terminals in another tab, as long as that follows it. A tab whose leader grants none never loads this file. */
import { Errno, VfsErrnoError } from "../../../../../vfs/errno.ts"
import { reportLater } from "../../../own/callbacks.ts"
import type { RemoteTerminal } from "../../../types/tabs.ts"
import type { Channel, ViewLinks } from "../surroundings.ts"
import { type FromLeader, type FromViewer, type Granted, LeaderSays } from "./messages.ts"
import { Remote } from "./remote.ts"

/** While somebody looks at the tab, it has a channel to the leader, and a lock that says that it is still there. */
interface Line {
  readonly channel: Channel<FromViewer>
  readonly over: AbortController
  /** Lists arrive in order. A new grant always has a number above this one. */
  newest: number
}

export class Watching {
  /** By the name that the leader has given them. */
  private readonly terminals = new Map<string, Remote>()
  private line: Line | undefined
  /** Nobody looks at the tab. */
  private isHidden = false

  /** `ask` asks the leader to show its terminals. `onChange` gets all that there are now. */
  constructor(
    private readonly links: ViewLinks,
    private readonly newId: () => string,
    private readonly ask: (viewer: string) => void,
    private readonly format: string | undefined,
    private readonly onChange: (terminals: readonly RemoteTerminal[]) => void,
  ) {}
  /** Number of per-terminal records still held by this view. */
  get retainedCopies(): number {
    return this.terminals.size
  }
  /** Somebody looks at the tab, and the leader has terminals for it. */
  show(): void {
    this.isHidden = false
    for (const terminal of this.terminals.values()) terminal.resume()
    if (!this.line) this.open()
  }
  hide(): void {
    this.isHidden = true
    for (const terminal of this.terminals.values()) terminal.pause()
    this.rest()
  }
  /**
   * A hidden tab needs no channel, and without one its sizes count for nothing. But keys that are on their way must not get lost,
   * because nobody would hear of it. So the channel stays open until the leader has all of them.
   */
  private rest(): void {
    if (!this.isHidden) return
    for (const { hasKeys } of this.terminals.values()) if (hasKeys) return
    this.hangUp()
  }
  lost(): void {
    this.end(new VfsErrnoError(Errno.EPIPE, "The terminal leader is gone"))
  }
  end(error?: VfsErrnoError): void {
    this.hangUp()
    const all = Array.from(this.terminals.values())
    this.terminals.clear()
    for (const terminal of all) terminal.end(error)
    if (all.length > 0) this.onChange([])
  }

  private open(): void {
    // Each time another name, because the leader may hear the question before it hears that the last one is over.
    const viewer = this.newId()
    const over = new AbortController()
    const channel = this.links.open<FromViewer>(viewer, (data) => {
      this.hear(data as FromLeader)
      this.rest()
    })
    const line: Line = { channel, over, newest: 0 }
    this.line = line
    this.links.hold(viewer, over.signal).then(
      () => {
        if (this.line === line) this.ask(viewer)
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
    for (const terminal of this.terminals.values()) terminal.letGo()
  }
  private readonly say = (message: FromViewer): void => this.line?.channel.post(message)

  private hear(message: FromLeader): void {
    if (message.kind === LeaderSays.Terminals) return this.have(message.terminals)
    if (message.kind === LeaderSays.Over) return this.lost()
    const terminal = Array.from(this.terminals.values()).find(({ copy }) => copy === message.copy)
    if (!terminal) return
    if (message.kind === LeaderSays.Typed) return terminal.typed(message.count)
    if (message.kind === LeaderSays.Capturing) return terminal.capturing(message.request)
    if (message.kind === LeaderSays.Drain) return terminal.drain()
    if (message.kind === LeaderSays.Finished) return terminal.finish()
    if (message.kind === LeaderSays.Expired) {
      terminal.end(revoked())
      return this.forget(terminal)
    }
    terminal.take(message)
  }
  /** One that was here before somebody looked away goes on. */
  private have(granted: readonly Granted[]): void {
    const { line } = this
    if (!line) return
    const { newest } = line
    const before = Array.from(this.terminals.values())
    this.terminals.clear()
    for (const one of granted) {
      const old = before.find((terminal) => isSame(terminal, one))
      // A list already in flight at close can still name that copy.
      if (!old && one.copy <= newest) continue
      line.newest = Math.max(line.newest, one.copy)
      const terminal = old ?? this.make(one)
      this.terminals.set(one.id, terminal)
      if (terminal.copy === undefined) terminal.begin(one.copy)
    }
    const now = Array.from(this.terminals.values())
    for (const terminal of before) if (!now.includes(terminal)) terminal.end(revoked())
    const isUnchanged = now.length === before.length && now.every((one, at) => one === before[at])
    if (!isUnchanged) this.onChange(now)
  }
  private make(granted: Granted): Remote {
    const terminal: Remote = new Remote(granted, this.format, this.say, () => {
      this.forget(terminal)
      this.rest()
    })
    if (this.isHidden) terminal.pause()
    return terminal
  }
  private forget(terminal: Remote): void {
    if (this.terminals.get(terminal.id) !== terminal) return
    this.terminals.delete(terminal.id)
    this.onChange(Array.from(this.terminals.values()))
  }
}

const revoked = () => new VfsErrnoError(Errno.EACCES, "The terminal grant ended")

const isSame = (terminal: Remote, { id, isWritable }: Granted): boolean =>
  terminal.id === id && terminal.readOnly === !isWritable
