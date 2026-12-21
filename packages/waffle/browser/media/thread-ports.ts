import { MessageChannelConstructor } from "../../proc/intrinsics.js"
import { MediaMessageType, SHARED_MEDIA_CONNECTION_ID } from "./protocol.js"

export interface MediaThreadPort {
  readonly port: MessagePort
  revoke(): void
  closeUnposted(): void
}

interface MediaPortOwner {
  opening(): boolean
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
  readonly #draining = new Set<MessagePort>()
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
    const channel = this.#claimed || this.#revoked ? new MessageChannelConstructor() : this.#initial
    this.#claimed = true
    const { port1, port2 } = channel
    if (this.#revoked) disconnect(port1)
    else if (channel !== this.#initial) this.#bind(port1)
    return {
      port: port2,
      revoke: () => this.#detach(port1),
      closeUnposted: () => {
        if (this.#active.delete(port1) || this.#draining.delete(port1)) disconnect(port1)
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
    this.#finishDrain()
    this.releaseOpener()
  }

  #bind(port: MessagePort): void {
    this.#active.add(port)
    port.onmessage = (event: MessageEvent<unknown>) => this.#receive(port, event.data)
  }

  #detach(port: MessagePort): void {
    if (!this.#active.delete(port)) return
    // The claim CAS precedes delivery of OPEN. Until it arrives we cannot tell which
    // thread won. Only drain that message, never cancel an unidentified sibling.
    if (!this.#opener && this.owner.opening()) {
      this.#draining.add(port)
      return
    }
    disconnect(port)
    if (this.#opener === port && this.owner.opening()) this.owner.cancel()
    // A thread can exit immediately after publishing closed, dropping its queued CLOSE.
    if (this.owner.closed()) this.#close()
  }

  #finishDrain(): void {
    for (const port of this.#draining) disconnect(port)
    this.#draining.clear()
  }

  #close(): void {
    if (this.#closed) return
    this.#closed = true
    this.owner.close()
  }

  #receive(port: MessagePort, data: unknown): void {
    if (this.#revoked || !data || typeof data !== "object" || !("type" in data)) return
    const validId = "id" in data && data.id === SHARED_MEDIA_CONNECTION_ID
    if (this.#draining.has(port)) {
      if (data.type !== MediaMessageType.OPEN || !validId) return
      this.#finishDrain()
      this.owner.cancel()
      return
    }
    if (!this.#active.has(port)) return
    if (data.type === MediaMessageType.OPEN) {
      if (this.#opener || this.#closed) return
      if (!validId) return this.owner.invalidOpen()
      this.#finishDrain()
      this.#opener = port
      this.owner.open()
      return
    }
    if (!validId) return
    if (data.type === MediaMessageType.CANCEL_OPEN && port === this.#opener) this.owner.cancel()
    if (data.type === MediaMessageType.CLOSE && this.owner.closed()) this.#close()
  }
}
