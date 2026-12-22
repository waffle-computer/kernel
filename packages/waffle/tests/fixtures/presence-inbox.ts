import {
  PresenceRole,
  type PresenceHost,
  type PresenceState,
} from "../../vfs/ownership/presence.js"
import {
  decodePresenceMessage,
  presenceChannelName,
  PresenceMessageKind,
} from "../../vfs/ownership/presence-protocol.js"

/** Record what this page actually processed, even if a message arrived before the lock lookup finished. */
export class PresenceInbox {
  answers = 0
  private readonly intact = new Set<string>()
  /** The id the page takes part as: the first one it asks for. */
  private page: string | undefined

  observe(workspace: string, host: PresenceHost): PresenceHost {
    const channel = presenceChannelName(workspace)
    let listening = false
    return {
      ...host,
      newId: () => {
        const id = host.newId()
        this.page ??= id
        return id
      },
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
      if (message?.kind === PresenceMessageKind.Here) this.answers++
      if (message?.kind !== PresenceMessageKind.Intact || !this.page) return
      if (message.pages.includes(this.page)) this.intact.add(message.leaderId)
    }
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
