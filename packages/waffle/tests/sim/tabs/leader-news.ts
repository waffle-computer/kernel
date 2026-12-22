import {
  PresenceMessageKind,
  type PresenceMessage,
} from "../../../vfs/ownership/presence-protocol.ts"

/** What a page heard of the storage of others that led. */
export class LeaderNews {
  /** Leaders that said their storage is intact, since the page last joined. */
  private readonly intact = new Set<string>()
  private readonly changed = new Set<string>()

  constructor(private readonly revision: number) {}

  /** The page takes part in presence anew, and no longer knows who said what. */
  rejoins(): void {
    this.intact.clear()
  }

  hears(message: PresenceMessage): void {
    // A page cannot read what another revision says of its storage.
    if (message.rev !== this.revision) return
    if (message.kind === PresenceMessageKind.Intact) this.intact.add(message.leaderId)
    if (message.kind === PresenceMessageKind.Lost && this.intact.has(message.leaderId))
      this.changed.add(message.leaderId)
  }

  /**
   * Leaders that said their storage is intact, and then that it is gone. By any of them the page
   * takes its whole document for one from before a clear.
   */
  get provesOld(): ReadonlySet<string> {
    return this.changed
  }
}
