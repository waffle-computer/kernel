/** What a tab sees of the runtime that another tab has. */
import { reportLater, tell } from "../../own/callbacks.ts"
import type { JsonValue, RemoteTerminal, RuntimeView } from "../../types/tabs.ts"
import type { Here, Published } from "./messages.ts"
import type { ViewLinks } from "./surroundings.ts"
import type { Watching } from "./terminals/watching.ts"

/** How a view gets the leader's terminals. */
export interface Asking {
  readonly format: string | undefined
  readonly links: ViewLinks
  readonly newId: () => string
  /** Asks the leader to show them to the view with this name. */
  readonly ask: (viewer: string) => void
}
const loadWatching = (): Promise<Pick<typeof import("./terminals/watching.ts"), "Watching">> =>
  import("./terminals/watching.ts")

export class LeaderView implements RuntimeView {
  terminals: readonly RemoteTerminal[] = []
  readonly surfaces = []
  onTerminalsChange: RuntimeView["onTerminalsChange"]
  onStateChange: RuntimeView["onStateChange"]
  private published: Published | undefined
  private isOver = false
  /** The leader has terminals for others. */
  private isServing = false
  private watching: Watching | undefined
  private isLoading = false

  constructor(
    readonly leaderId: string,
    private isSeen: boolean,
    private readonly asking: Asking,
  ) {}
  get state(): JsonValue | undefined {
    return this.published?.state
  }
  /** The leader says the same again whenever a tab asks. */
  hear({ isServing = false, published }: Here): void {
    if (this.isOver) return
    this.isServing = isServing
    this.adjust()
    if (published?.count === this.published?.count) return
    this.published = published
    if (published && this.onStateChange) tell(this.onStateChange, published.state)
  }
  /** Whether somebody looks at this tab. */
  see(isSeen: boolean): void {
    this.isSeen = isSeen
    this.adjust()
  }
  lost(): void {
    this.isOver = true
    this.watching?.lost()
  }
  disconnect(): void {
    this.isOver = true
    this.watching?.end()
  }

  /** The terminals come only while somebody looks. */
  private adjust(): void {
    if (this.isOver) return
    if (!this.isServing) return this.watching?.lost()
    if (!this.isSeen) return this.watching?.hide()
    if (this.watching) this.watching.show()
    else void this.load()
  }
  private async load(): Promise<void> {
    if (this.isLoading) return
    this.isLoading = true
    try {
      const { Watching } = await loadWatching()
      const { links, newId, ask } = this.asking
      this.watching = new Watching(links, newId, ask, this.asking.format, (terminals) =>
        this.have(terminals),
      )
      this.adjust()
    } catch (error) {
      // The leader's next word tries again.
      reportLater(error)
    } finally {
      this.isLoading = false
    }
  }
  private have(terminals: readonly RemoteTerminal[]): void {
    this.terminals = terminals
    if (this.onTerminalsChange) tell(this.onTerminalsChange, terminals)
  }
}
