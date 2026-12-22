import type { ActorHost } from "../host.ts"
import type { ChannelHub, ChannelPeer, OriginChannel } from "../origin/channels.ts"
import { type OriginPage, PageEventType } from "../origin/page.ts"
import { SimMessageEvent } from "../ports.ts"

class SimPageTransitionEvent extends Event {
  readonly persisted: boolean

  constructor(type: string, init: { readonly persisted?: boolean } = {}) {
    super(type)
    this.persisted = init.persisted ?? false
  }
}

class SimDocument extends EventTarget {
  constructor(private readonly page: OriginPage) {
    super()
  }

  get visibilityState(): DocumentVisibilityState {
    return this.page.visibilityState
  }
}

/** `document`, and the part of `window` that hears of the page's own events. */
export function documentGlobals(page: OriginPage) {
  const document = new SimDocument(page)
  const window = new EventTarget()
  page.listen(({ type, persisted }) => {
    if (type === PageEventType.VisibilityChange) document.dispatchEvent(new Event(type))
    else window.dispatchEvent(new SimPageTransitionEvent(type, { persisted }))
  })
  return {
    document,
    PageTransitionEvent: SimPageTransitionEvent,
    addEventListener: window.addEventListener.bind(window),
    removeEventListener: window.removeEventListener.bind(window),
  }
}

/** The `BroadcastChannel` constructor `actor` sees. */
export function broadcastChannelFor(actor: ActorHost, peer: ChannelPeer, hub: ChannelHub) {
  return class BroadcastChannel extends EventTarget {
    onmessage: ((event: SimMessageEvent) => void) | null = null
    private readonly channel: OriginChannel<unknown>

    constructor(readonly name: string) {
      super()
      actor.enter("BroadcastChannel")
      this.channel = hub.open(peer, name, (data) => {
        const event = new SimMessageEvent("message", { data })
        this.onmessage?.(event)
        this.dispatchEvent(event)
      })
    }

    postMessage(message: unknown): void {
      actor.enter("BroadcastChannel.postMessage")
      this.channel.post(message)
    }

    close(): void {
      actor.enter("BroadcastChannel.close")
      this.channel.close()
    }
  }
}
