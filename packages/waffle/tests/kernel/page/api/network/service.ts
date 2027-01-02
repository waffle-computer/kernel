/** A service behind a local listener, as a product would write one: it knows nothing but the listener's port. */
import {
  LocalOp,
  type LocalSocketEvent,
  type LocalSocketRequest,
  type PeerCredentials,
} from "../../../../../kernel/page/types/network.ts"

export type Reply = Extract<LocalSocketEvent, { readonly op: typeof LocalOp.Reply }>
type Accepted = Extract<LocalSocketEvent, { readonly op: typeof LocalOp.Accepted }>
type WithoutId<Request> = Request extends unknown ? Omit<Request, "id"> : never
export type Wish = WithoutId<LocalSocketRequest>

const MOST = 65_536

export class Service {
  private last = 0
  private readonly asked = new Map<number, (reply: Reply) => void>()
  /** The numbers of the replies in the order in which they came. */
  readonly answered: number[] = []

  constructor(
    private readonly port: MessagePort,
    private readonly onProgram: (client: Client, who: PeerCredentials, image?: number) => unknown,
  ) {
    port.onmessage = ({ data }: MessageEvent<LocalSocketEvent>) => this.hear(data)
  }
  ask(wish: Wish): Promise<Reply> {
    const id = ++this.last
    return new Promise((resolve) => {
      this.asked.set(id, resolve)
      this.port.postMessage({ ...wish, id })
    })
  }
  private hear(event: LocalSocketEvent): void {
    if (event.op === LocalOp.Accepted) return this.meet(event)
    this.answered.push(event.id)
    this.asked.get(event.id)!(event)
    this.asked.delete(event.id)
  }
  private meet({ client, credentials, generation }: Accepted): void {
    this.onProgram(new Client(this, client), credentials, generation)
  }
}
/** One program that has connected. */
export class Client {
  constructor(
    private readonly service: Service,
    readonly number: number,
  ) {}
  /** `handles` are IDs of the listener, whose files go with the bytes. */
  send(data: Uint8Array, handles: readonly string[] = []): Promise<Reply> {
    return this.service.ask({ op: LocalOp.Send, client: this.number, data, handles })
  }
  /** `capacity` is for how many files there is room. */
  receive(length = MOST, capacity = 0): Promise<Reply> {
    return this.service.ask({ op: LocalOp.Receive, client: this.number, length, capacity })
  }
  close(): Promise<Reply> {
    return this.service.ask({ op: LocalOp.Close, client: this.number })
  }
  /** Every byte, in as many turns as it takes. */
  async sendAll(data: Uint8Array): Promise<void> {
    for (let at = 0; at < data.length;) {
      const { errno, count = 0 } = await this.send(data.subarray(at, at + MOST))
      if (errno !== 0) throw new Error(`send: errno ${errno}`)
      at += count
    }
  }
  /** The same as one text. */
  async text(): Promise<string> {
    let text = ""
    const decoder = new TextDecoder()
    for await (const bytes of this.all()) text += decoder.decode(bytes, { stream: true })
    return text
  }
  /** What comes until the program has sent its last byte. */
  async *all(): AsyncGenerator<Uint8Array> {
    for (;;) {
      const { errno, data } = await this.receive()
      if (errno !== 0 || !data) throw new Error(`receive: errno ${errno}`)
      if (data.length === 0) return
      yield data
    }
  }
}
