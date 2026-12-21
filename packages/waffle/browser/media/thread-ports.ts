import { MessageChannelConstructor } from "../../proc/intrinsics.js"
import {
  FIRST_MEDIA_CLAIM,
  LAST_MEDIA_CLAIM,
  MediaMessageType,
  SHARED_MEDIA_CONNECTION_ID,
} from "./protocol.js"

export interface MediaThreadPort {
  readonly port: MessagePort
  readonly claimToken: number
  revoke(): void
  closeUnposted(): void
}

interface MediaPortOwner {
  claim(): number
  closed(): boolean
  open(): void
  cancel(): void
  close(): void
  invalidOpen(): void
}

function disconnect(port: MessagePort): void {
  port.onmessage = null
  port.close()
}

/** All threads use one connection. Only the thread that sent OPEN can abandon that attempt. */
export class MediaThreadPorts {
  readonly #active = new Set<MessagePort>()
  #nextClaim = FIRST_MEDIA_CLAIM - 1
  readonly #initial = new MessageChannelConstructor()
  #claimed = false
  #opener: MessagePort | undefined
  #revoked = false
  #closed = false

  constructor(private readonly owner: MediaPortOwner) {
    this.#bind(this.#initial.port1)
  }

  get initialPort(): MessagePort {
    return this.#initial.port2
  }

  attach(): MediaThreadPort {
    if (this.#nextClaim < LAST_MEDIA_CLAIM)
      throw new RangeError("Media thread identities exhausted")
    const channel = this.#claimed || this.#revoked ? new MessageChannelConstructor() : this.#initial
    this.#claimed = true
    const { port1, port2 } = channel
    if (this.#revoked) disconnect(port1)
    else if (channel !== this.#initial) this.#bind(port1)
    const claimToken = channel === this.#initial ? FIRST_MEDIA_CLAIM : this.#nextClaim--
    return {
      port: port2,
      claimToken,
      revoke: () => this.#detach(port1, claimToken),
      closeUnposted: () => {
        if (this.#active.delete(port1)) disconnect(port1)
        port2.close()
      },
    }
  }

  releaseOpener(): void {
    this.#opener = undefined
  }

  revokeAll(): void {
    this.#revoked = true
    for (const port of this.#active) disconnect(port)
    this.#active.clear()
    this.releaseOpener()
  }

  #bind(port: MessagePort): void {
    this.#active.add(port)
    port.onmessage = (event: MessageEvent<unknown>) => this.#receive(port, event.data)
  }

  #detach(port: MessagePort, claimToken: number): void {
    if (!this.#active.delete(port)) return
    disconnect(port)
    // A Worker may stop between its claim CAS and the OPEN message.
    if (this.owner.claim() === claimToken) this.owner.cancel()
    // A thread can exit immediately after publishing closed, dropping its queued CLOSE.
    if (this.owner.closed()) this.#close()
  }

  #close(): void {
    if (this.#closed) return
    this.#closed = true
    this.owner.close()
  }

  #receive(port: MessagePort, data: unknown): void {
    if (this.#revoked || !data || typeof data !== "object" || !("type" in data)) return
    const validId = "id" in data && data.id === SHARED_MEDIA_CONNECTION_ID
    if (!this.#active.has(port)) return
    if (data.type === MediaMessageType.OPEN) {
      if (this.#opener || this.#closed) return
      if (!validId) return this.owner.invalidOpen()
      this.#opener = port
      this.owner.open()
      return
    }
    if (!validId) return
    if (data.type === MediaMessageType.CANCEL_OPEN && port === this.#opener) this.owner.cancel()
    if (data.type === MediaMessageType.CLOSE && this.owner.closed()) this.#close()
  }
}
