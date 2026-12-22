import {
  PresenceRole,
  type PresenceHost,
  type PresenceState,
} from "../../vfs/ownership/presence.js"
import {
  decodePresenceMessage,
  type HereMessage,
  type IntactMessage,
  presenceChannelName,
  PresenceMessageKind,
} from "../../vfs/ownership/presence-protocol.js"

/** Record what this page actually processed, even if a message arrived before the lock lookup finished. */
export class PresenceInbox {
  answers = 0
  /** The first storage check each leader announced to this page. */
  private readonly firstChecks = new Map<string, number>()
  /** Leaders whose storage was intact in a check that began while this page was open. */
  private readonly intact = new Set<string>()

  observe(workspace: string, host: PresenceHost): PresenceHost {
    const channel = presenceChannelName(workspace)
    let listening = false
    return {
      ...host,
      channel: (name, receive) => {
        // Later channels on the same name only send a probe to the page itself.
        if (listening || name !== channel) return host.channel(name, receive)
        listening = true
        return host.channel(name, this.recordAfter(receive, host.revision))
      },
    }
  }

  private recordAfter(receive: (data: unknown) => void, revision: number) {
    return (data: unknown) => {
      receive(data)
      const message = decodePresenceMessage(data, revision)
      if (message?.kind === PresenceMessageKind.Here) this.heardHere(message)
      if (message?.kind === PresenceMessageKind.Intact) this.heardIntact(message)
    }
  }

  private heardHere({ leaderId, check }: HereMessage): void {
    this.answers++
    if (check === undefined || this.firstChecks.has(leaderId)) return
    this.firstChecks.set(leaderId, check)
  }

  private heardIntact({ leaderId, check }: IntactMessage): void {
    const first = this.firstChecks.get(leaderId)
    if (first !== undefined && first <= check) this.intact.add(leaderId)
  }

  followsIntact({ role, wait, leaderId }: PresenceState): boolean {
    return (
      role === PresenceRole.Follower &&
      wait === undefined &&
      leaderId !== undefined &&
      this.intact.has(leaderId)
    )
  }
}
