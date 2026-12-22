import { cloneMessage, TransferablePort, type ClonedMessage } from "./clone.ts"
import type { SimEvent } from "./events.ts"
import type { ActorHost } from "./host.ts"

type MessageHandler = ((event: SimMessageEvent) => void) | null

/** What the trace says about a message in place of its contents. */
export type DescribeMessage = (message: ClonedMessage) => unknown

/** The engine's own event refuses simulated ports, and stamps the host's time. */
export class SimMessageEvent extends Event {
  private readonly init: MessageEventInit

  constructor(type: string, init: MessageEventInit = {}) {
    super(type)
    this.init = init
  }

  get data(): unknown {
    return this.init.data
  }

  get ports(): readonly MessagePort[] {
    return this.init.ports ?? []
  }

  get origin(): string {
    return ""
  }

  get lastEventId(): string {
    return ""
  }

  get source(): null {
    return null
  }

  override get timeStamp(): number {
    return 0
  }
}

/** One end of a channel. It outlives the port objects that hold it as it moves between actors. */
class Endpoint {
  peer!: Endpoint
  /** Who listens. `undefined` while the end is on its way in a message. */
  owner: ActorHost | undefined
  holder: SimMessagePort | undefined
  closed = false
  /** The browser closed it, and no longer lets it move. */
  severed = false
  private enabled = false
  /** Messages with nobody listening yet. */
  private backlog: ClonedMessage[] = []
  private scheduled: { readonly event: SimEvent; readonly message: ClonedMessage }[] = []

  constructor(
    readonly name: string,
    private readonly describe: DescribeMessage,
  ) {}

  get open(): boolean {
    return !this.closed && (this.owner?.alive ?? true)
  }

  /** Whether a message could still cross. */
  get connected(): boolean {
    return this.open && this.peer.open
  }

  accept(message: ClonedMessage): void {
    if (this.enabled) this.schedule(message)
    else this.backlog.push(message)
  }

  enable(): void {
    if (this.enabled) return
    this.enabled = true
    for (const message of this.backlog.splice(0)) this.schedule(message)
  }

  /** Stop listening. What has not been delivered goes with the end, in order. */
  detach(): void {
    for (const { event } of this.scheduled) event.cancelled = true
    this.backlog = this.scheduled.map(({ message }) => message).concat(this.backlog)
    this.scheduled = []
    this.enabled = false
    this.owner = undefined
    this.holder = undefined
  }

  /** Close without a word to its holder: what is under way is lost, and nothing is heard again. */
  sever(): void {
    this.closed = true
    this.severed = true
    for (const { event } of this.scheduled.splice(0)) event.cancelled = true
    this.backlog = []
  }

  private schedule(message: ClonedMessage): void {
    const owner = this.owner!
    const event = owner.post({
      kind: "message",
      queue: this.name,
      detail: this.describe(message),
      delay: owner.transit(),
      run: () => this.deliver(message),
    })
    this.scheduled.push({ event, message })
  }

  private deliver(message: ClonedMessage): void {
    this.scheduled.shift()
    adoptPorts(message, this.owner!)
    const ports = message.ports as readonly unknown[] as MessagePort[]
    this.holder?.dispatchEvent(new SimMessageEvent("message", { data: message.value, ports }))
  }
}

/** The actor a message reached now holds the ports in it. */
function adoptPorts(message: ClonedMessage, owner: ActorHost): void {
  for (const port of message.ports) if (port instanceof SimMessagePort) port.adopt(owner)
}

/** Only this module makes ports, as only a `MessageChannel` does in a browser. */
const PORT_KEY = Symbol("simulated port")

export class SimMessagePort extends TransferablePort {
  private endpoint: Endpoint | undefined
  private handler: MessageHandler = null

  constructor(key: typeof PORT_KEY, endpoint?: Endpoint) {
    super()
    if (key !== PORT_KEY) throw new TypeError("Illegal constructor")
    if (endpoint) this.hold(endpoint)
    this.addEventListener("message", (event) => this.handler?.(event as SimMessageEvent))
  }

  get attached(): boolean {
    return this.endpoint !== undefined && !this.endpoint.severed
  }

  get name(): string {
    return this.endpoint?.name ?? "detached port"
  }

  get onmessage(): MessageHandler {
    return this.handler
  }

  /** Setting a handler also starts the port, as in browsers. */
  set onmessage(handler: MessageHandler) {
    this.handler = handler
    if (handler) this.start()
  }

  postMessage(message: unknown, options?: readonly unknown[] | { transfer?: unknown[] }): void {
    const endpoint = this.endpoint
    // An actor that was cut off runs to the end of its turn, and nobody hears it.
    if (endpoint?.owner?.alive === false) return
    const transfer = Array.isArray(options)
      ? options
      : (options as StructuredSerializeOptions)?.transfer
    endpoint?.owner?.enter("MessagePort.postMessage")
    const cloned = cloneMessage(message, transfer, this)
    if (!endpoint || endpoint.closed || !endpoint.peer.open) {
      for (const port of cloned.ports) if (port instanceof SimMessagePort) port.close()
      return
    }
    endpoint.peer.accept(cloned)
  }

  start(): void {
    this.endpoint?.enable()
  }

  close(): void {
    if (this.endpoint) this.endpoint.closed = true
  }

  adopt(owner: ActorHost): void {
    if (this.endpoint) this.endpoint.owner = owner
  }

  successor(): SimMessagePort {
    return new SimMessagePort(PORT_KEY)
  }

  moveTo(successor: SimMessagePort): void {
    const endpoint = this.endpoint!
    this.endpoint = undefined
    endpoint.detach()
    successor.hold(endpoint)
  }

  private hold(endpoint: Endpoint): void {
    this.endpoint = endpoint
    endpoint.holder = this
  }
}

/** Makes and names the channels of one world. */
export class Channels {
  private count = 0
  private readonly endpoints: Endpoint[] = []
  /** The ends that code made with `new MessageChannel()`. A Worker's own channel is not one. */
  private readonly made: Endpoint[] = []

  constructor(private readonly describe: DescribeMessage) {}

  /** Two connected ports, held by `owner` and `other`. */
  connect(owner: ActorHost, other: ActorHost): readonly [SimMessagePort, SimMessagePort] {
    const [near, far] = this.pair(owner, other)
    return [new SimMessagePort(PORT_KEY, near), new SimMessagePort(PORT_KEY, far)]
  }

  /**
   * Every channel that code has made so far carries nothing any more, and nobody is told. Ports of
   * `connect()` go on.
   */
  severMade(): void {
    for (const end of this.made.splice(0)) end.sever()
  }

  private pair(owner: ActorHost, other: ActorHost): readonly [Endpoint, Endpoint] {
    this.count += 1
    const near = new Endpoint(`port:${this.count}a`, this.describe)
    const far = new Endpoint(`port:${this.count}b`, this.describe)
    near.peer = far
    far.peer = near
    near.owner = owner
    far.owner = other
    this.endpoints.push(near, far)
    return [near, far]
  }

  /** How many ports `owner` holds that still reach another. */
  connectedTo(owner: ActorHost): number {
    return this.endpoints.filter((end) => end.owner === owner && end.connected).length
  }

  /** The `MessageChannel` constructor `actor` sees. */
  constructorFor(actor: ActorHost): new () => { port1: SimMessagePort; port2: SimMessagePort } {
    const make = () => {
      const ends = this.pair(actor, actor)
      this.made.push(...ends)
      return ends
    }
    return class MessageChannel {
      readonly port1: SimMessagePort
      readonly port2: SimMessagePort

      constructor() {
        actor.enter("MessageChannel")
        const [near, far] = make()
        this.port1 = new SimMessagePort(PORT_KEY, near)
        this.port2 = new SimMessagePort(PORT_KEY, far)
      }
    }
  }
}

/** `structuredClone` as `actor` sees it. Moved ports stay with the actor. */
export function structuredCloneFor(actor: ActorHost) {
  return (value: unknown, options?: { transfer?: unknown[] }): unknown => {
    const cloned = cloneMessage(value, options?.transfer)
    adoptPorts(cloned, actor)
    return cloned.value
  }
}
