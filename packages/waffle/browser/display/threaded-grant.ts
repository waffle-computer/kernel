import { MessageChannelConstructor } from "../../proc/intrinsics/host.js"
import { settleGraphicsOpen } from "./open.js"
import {
  GPU_ERRNO,
  GPU_TERMINAL,
  OpenClaim,
  OpenControl,
  type GraphicsGrant,
  type GraphicsOpen,
} from "./protocol.js"

/** Per-thread MessagePort handle issued on one shared display grant. */
export interface GrantThreadPort {
  readonly port: MessagePort
  /** Close only this thread's page-side port; never revokes the grant or shared rings. */
  revoke(): void
  /** Close both sides when the port never reached a guest Worker. */
  closeUnposted(): void
}

/**
 * Multiplexes distinct per-Worker MessagePorts onto a single display grant without introducing
 * a second grant or connection registry. Non-threaded launches use the initial port directly.
 */
export class GrantPortHub {
  readonly #ports = new Set<MessagePort>()
  #handler: ((data: unknown) => void) | undefined
  readonly #initialPort: MessagePort
  readonly #initialGuestPort: MessagePort
  #initialClaimed = false
  #sharedOpen: GraphicsOpen | undefined
  #sharedOpened = false
  #revoking = false
  #revoked = false

  constructor(initialPort: MessagePort, initialGuestPort: MessagePort) {
    this.#initialPort = initialPort
    this.#initialGuestPort = initialGuestPort
    this.#ports.add(initialPort)
  }

  get hasSharedOpen(): boolean {
    return this.#sharedOpen !== undefined
  }

  setHandler(handler: (data: unknown) => void): void {
    this.#handler = handler
    if (this.#revoked) return
    for (const port of this.#ports) this.#bindPort(port)
  }

  bindSharedOpen(open: GraphicsOpen): void {
    if (this.#sharedOpen && this.#sharedOpen !== open) {
      throw new Error("Graphics grant already has pre-shared backing")
    }
    this.#sharedOpen = open
    if (this.#revoking || this.#revoked) {
      settleGraphicsOpen(open, GPU_ERRNO.terminal, GPU_TERMINAL.revoked)
    }
  }

  /**
   * Resolve the authoritative `GraphicsOpen` to admit: for a non-shared grant returns `open`;
   * for a pre-shared threaded grant validates `open.id` and the atomic `OpenClaim.opening` state
   * on the page-owned pre-shared control SAB and returns the page's own charged `GraphicsOpen`
   * (structured clone across Workers produces distinct JS wrapper objects for the same SAB).
   */
  resolveSharedOpen(open: GraphicsOpen): GraphicsOpen | undefined {
    const shared = this.#sharedOpen
    if (!shared) return open
    if (open.id !== shared.id) return undefined
    if (Atomics.load(new Int32Array(shared.control), OpenControl.claim) !== OpenClaim.opening) {
      return undefined
    }
    return shared
  }

  /** Returns false if this pre-shared grant already admitted its one primary open. */
  claimSharedOpen(): boolean {
    if (!this.#sharedOpen) return true
    if (this.#sharedOpened) return false
    this.#sharedOpened = true
    return true
  }

  attachPort(): GrantThreadPort {
    if (this.#revoking || this.#revoked) return this.#closedThreadPort()
    if (!this.#initialClaimed) {
      this.#initialClaimed = true
      return this.#wrapPort(this.#initialPort, this.#initialGuestPort)
    }
    const channel = new MessageChannelConstructor()
    this.#ports.add(channel.port1)
    if (this.#handler) this.#bindPort(channel.port1)
    return this.#wrapPort(channel.port1, channel.port2)
  }

  /** Settle pre-shared backing during image-wide grant revocation before service retirement finishes. */
  settleShared(reason: number = GPU_TERMINAL.revoked): void {
    this.#revoking = true
    if (this.#sharedOpen) settleGraphicsOpen(this.#sharedOpen, GPU_ERRNO.terminal, reason)
  }

  /** Final image-wide retirement: settle shared backing and close every remaining page-side port. */
  revokeAll(reason: number = GPU_TERMINAL.revoked): void {
    this.settleShared(reason)
    if (this.#revoked) return
    this.#revoked = true
    this.#handler = undefined
    for (const port of Array.from(this.#ports)) {
      port.onmessage = null
      port.close()
    }
    this.#ports.clear()
  }

  #bindPort(port: MessagePort): void {
    port.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (this.#revoked) return
      this.#handler?.(data)
    }
  }

  #closedThreadPort(): GrantThreadPort {
    const channel = new MessageChannelConstructor()
    channel.port1.close()
    return {
      port: channel.port2,
      revoke() {},
      closeUnposted() {
        channel.port2.close()
      },
    }
  }

  #wrapPort(pagePort: MessagePort, guestPort: MessagePort): GrantThreadPort {
    let closed = false
    const revoke = () => {
      if (closed) return
      closed = true
      this.#ports.delete(pagePort)
      pagePort.onmessage = null
      pagePort.close()
    }
    return {
      port: guestPort,
      revoke,
      closeUnposted: () => {
        revoke()
        guestPort.close()
      },
    }
  }
}

const hubs = new WeakMap<GraphicsGrant, GrantPortHub>()

export function registerGrantPortHub(grant: GraphicsGrant, hub: GrantPortHub): void {
  hubs.set(grant, hub)
}

export function grantPortHub(grant: GraphicsGrant): GrantPortHub | undefined {
  return hubs.get(grant)
}

export function attachGrantThreadPort(grant: GraphicsGrant): GrantThreadPort {
  const hub = hubs.get(grant)
  if (!hub) throw new Error("Graphics grant has no display port hub")
  return hub.attachPort()
}

export function bindGrantSharedOpen(grant: GraphicsGrant, open: GraphicsOpen): void {
  const hub = hubs.get(grant)
  if (!hub) throw new Error("Graphics grant has no display port hub")
  hub.bindSharedOpen(open)
}
