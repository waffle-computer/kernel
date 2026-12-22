import { OriginTaskKind, realmTasks, type OriginTasks } from "./tasks.ts"

/** A page as the channels see it: one that is suspended or closed neither posts nor hears. */
export interface ChannelPeer {
  readonly name: string
  readonly suspended: boolean
  readonly closed: boolean
}

/** One page's end of a named channel. */
export interface OriginChannel<Message> {
  post(message: Message): void
  close(): void
}

interface Subscriber {
  readonly page: ChannelPeer
  readonly name: string
  readonly receive: (data: unknown) => void
}

/**
 * Every BroadcastChannel of the origin: a post crosses to the browser as `relay` says, and from there
 * reaches every other open subscriber, a task later, or once the test lets messages to a held page
 * through.
 */
export class ChannelHub {
  private readonly subscribers = new Set<Subscriber>()
  /** Deliveries to held pages, by page, in order. */
  private readonly held = new Map<string, (() => void)[]>()
  /** Every message posted on any channel, in order. */
  readonly traffic: {
    readonly page: string
    readonly channel: string
    readonly message: unknown
  }[] = []

  constructor(private readonly tasks: OriginTasks = realmTasks) {}

  open<Message>(
    page: ChannelPeer,
    name: string,
    receive: (data: unknown) => void,
  ): OriginChannel<Message> {
    const subscriber: Subscriber = { page, name, receive }
    this.subscribers.add(subscriber)
    return {
      post: (message) => this.post(subscriber, message),
      close: () => this.subscribers.delete(subscriber),
    }
  }

  /** How many channels `page` has open. */
  openChannels(page: ChannelPeer): number {
    return Array.from(this.subscribers).filter((subscriber) => subscriber.page === page).length
  }

  /** Keep every message to `page` until `release`, as a page busy with a long task does. */
  hold(page: ChannelPeer): void {
    if (!this.held.has(page.name)) this.held.set(page.name, [])
  }

  /** Deliver what `page` was held from, in order, and stop holding it. */
  release(page: ChannelPeer): void {
    const queue = this.held.get(page.name) ?? []
    this.held.delete(page.name)
    for (const deliver of queue) this.tasks.post(page.name, deliver, OriginTaskKind.Message)
  }

  /** The page is gone: its channels close without a word. */
  drop(page: ChannelPeer): void {
    for (const subscriber of Array.from(this.subscribers))
      if (subscriber.page === page) this.subscribers.delete(subscriber)
  }

  private post(from: Subscriber, message: unknown): void {
    const { page, name } = from
    if (page.suspended || page.closed) return
    if (!this.subscribers.has(from))
      throw new DOMException("The channel is closed", "InvalidStateError")
    this.traffic.push({ page: page.name, channel: name, message })
    // What the sender does with the message or the channel from here on changes nothing.
    const sent = structuredClone(message)
    this.tasks.relay(page.name, () => this.passOn(from, sent), OriginTaskKind.Broadcast)
  }

  private passOn(from: Subscriber, message: unknown): void {
    for (const peer of Array.from(this.subscribers)) {
      if (peer === from || peer.name !== from.name) continue
      this.send(peer, structuredClone(message))
    }
  }

  private send(peer: Subscriber, data: unknown): void {
    const deliver = () => {
      if (this.subscribers.has(peer) && !peer.page.suspended) peer.receive(data)
    }
    const queue = this.held.get(peer.page.name)
    if (queue) queue.push(deliver)
    else this.tasks.post(peer.page.name, deliver, OriginTaskKind.Message)
  }
}
