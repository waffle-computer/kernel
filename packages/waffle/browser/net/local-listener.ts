import { MessageChannelConstructor } from "../../proc/intrinsics/host.js"
import { EBADF, EAGAIN, EINVAL, ENOBUFS, ECANCELED } from "../../core/control/errno.js"
import { FilesystemError } from "../../core/filesystem.js"
import type { LocalBind, PeerCredentials, ReceivedTransfer } from "../../vfs/worker/protocol.js"
import { NetDomain, NetProtocol, NetType, type KernelSocketEndpoint } from "./endpoints.js"
import { SocketCallResult } from "./net-constants.js"
import { NET_LANE_PAYLOAD_BYTES, NET_SCM_MAX_FD, NET_UNIX_PATH_MAX } from "./socket-lane-layout.js"
import { isEndpointTerminal, mapFsError } from "./socket-router-helpers.js"
import type { SocketOpServices } from "./socket-router-lane.js"

const LocalOp = {
  Send: "send",
  Receive: "receive",
  Close: "close",
  Read: "read",
  Release: "release",
  Accepted: "accepted",
  Reply: "reply",
} as const

type Send = {
  readonly op: typeof LocalOp.Send
  readonly client: number
  readonly data: Uint8Array
  readonly handles?: readonly string[]
}
type Receive = {
  readonly op: typeof LocalOp.Receive
  readonly client: number
  readonly length: number
  readonly capacity: number
}
export type LocalSocketRequest = { readonly id: number } & (
  | Send
  | Receive
  | { readonly op: typeof LocalOp.Close; readonly client: number }
  | {
      readonly op: typeof LocalOp.Read
      readonly handle: string
      readonly offset: bigint
      readonly length: number
    }
  | { readonly op: typeof LocalOp.Release; readonly handle: string }
)
export type LocalSocketEvent =
  | {
      readonly op: typeof LocalOp.Accepted
      readonly client: number
      readonly credentials: PeerCredentials
    }
  | {
      readonly op: typeof LocalOp.Reply
      readonly id: number
      readonly errno: number
      readonly data?: Uint8Array
      readonly count?: number
      readonly handles?: ReceivedTransfer["handles"]
      readonly truncated?: boolean
    }

export interface RuntimeLocalListener {
  /** Transfer to the trusted service. Requests and replies carry no runtime objects. */
  readonly port: MessagePort
  /** Open one regular file read-only for this service, relative to a host lease. */
  openFile(directory: number, name: string): Promise<string>
  close(): Promise<void>
}

interface Client {
  readonly endpoint: KernelSocketEndpoint
  readonly stop: () => void
  send?: Send & { id: number }
  receive?: Receive & { id: number }
  sending: boolean
  receiving: boolean
}

const CLIENTS_PER_TURN = 16
const MAX_HANDLES = 4096
const ACCEPT_CLAIM = 1

/** A client occurs at most once in the ready set. An asynchronous VFS call does
 * not hold the turn, and each direction has at most one outstanding frame. */
class LocalService {
  private readonly channel = new MessageChannelConstructor()
  private readonly turns = new MessageChannelConstructor()
  private readonly ready = new Set<Client>()
  private readonly clients = new Map<number, Client>()
  private readonly handles = new Set<string>()
  private readonly pending = new Set<Promise<void>>()
  private reserved = 0
  private closed = false
  private readonly unsubscribe: () => void
  private scheduled = false
  constructor(
    private readonly services: SocketOpServices,
    private readonly listener: KernelSocketEndpoint,
  ) {
    this.channel.port1.onmessage = (event: MessageEvent<LocalSocketRequest>) =>
      this.request(event.data)
    this.turns.port1.onmessage = () => this.turn()
    this.unsubscribe = listener.onStateChange(() => this.schedule())
  }

  get port() {
    return this.channel.port2
  }

  async openFile(directory: number, name: string) {
    if (this.closed) throw new FilesystemError(EBADF)
    if (this.handles.size + this.reserved >= MAX_HANDLES) throw new FilesystemError(ENOBUFS)
    this.reserved++
    const open = this.services.fs.openTransferFile({
      directory,
      name,
      credentials: this.listener.localCredentials!,
    })
    const work = open
      .then(
        (id) => {
          this.handles.add(id)
        },
        () => {},
      )
      .finally(() => {
        this.reserved--
        this.pending.delete(work)
      })
    this.pending.add(work)
    const id = await open
    if (this.closed) throw new FilesystemError(ECANCELED)
    return id
  }

  private post(reply: LocalSocketEvent) {
    if (!this.closed) this.channel.port1.postMessage(reply)
  }

  private reply(id: number, errno: number) {
    this.post({ op: LocalOp.Reply, id, errno })
  }

  private run(id: number, task: Promise<void>) {
    const work = task
      .catch((error) => this.reply(id, mapFsError(error)))
      .finally(() => this.pending.delete(work))
    this.pending.add(work)
  }

  private schedule(client?: Client) {
    if (this.closed) return
    if (client) this.ready.add(client)
    if (this.scheduled) return
    this.scheduled = true
    this.turns.port2.postMessage(null)
  }

  private accept() {
    const endpoint = this.listener.claimNextAccept(ACCEPT_CLAIM)
    if (!endpoint) return false
    this.listener.commitClaimedAccept(ACCEPT_CLAIM)
    if (!endpoint.peerCredentials) {
      this.services.sockets.onLastRef(endpoint.id)
      return true
    }
    const client: Client = {
      endpoint,
      sending: false,
      receiving: false,
      stop: endpoint.onStateChange(() => {
        if (client.send || client.receive) this.schedule(client)
      }),
    }
    this.clients.set(endpoint.id, client)
    this.post({ op: LocalOp.Accepted, client: endpoint.id, credentials: endpoint.peerCredentials })
    return true
  }

  private turn() {
    this.scheduled = false
    for (let i = 0; i < CLIENTS_PER_TURN; i++) if (!this.accept()) break
    for (let i = 0; i < CLIENTS_PER_TURN; i++) {
      const client = this.ready.values().next().value
      if (!client) break
      this.ready.delete(client)
      if (client.send && !client.sending) this.run(client.send.id, this.send(client, client.send))
      if (client.receive && !client.receiving)
        this.run(client.receive.id, this.receive(client, client.receive))
    }
    if (this.ready.size || this.listener.pendingCount()) this.schedule()
  }

  private request(req: LocalSocketRequest) {
    if (this.closed) return
    if (req.op === LocalOp.Read || req.op === LocalOp.Release) {
      if (!this.handles.has(req.handle)) return this.reply(req.id, EBADF)
      this.run(req.id, this.file(req))
      return
    }
    const client = this.clients.get(req.client)
    if (!client) return this.reply(req.id, EBADF)
    if (req.op === LocalOp.Close) {
      this.closeClient(client)
      return this.reply(req.id, 0)
    }
    if (req.op === LocalOp.Send) {
      if (client.send) return this.reply(req.id, EAGAIN)
      if (
        !req.data.length ||
        req.data.length > NET_LANE_PAYLOAD_BYTES ||
        (req.handles?.length ?? 0) > NET_SCM_MAX_FD
      )
        return this.reply(req.id, EINVAL)
      client.send = req
    } else {
      if (client.receiving || client.receive) return this.reply(req.id, EAGAIN)
      if (
        !Number.isInteger(req.length) ||
        req.length <= 0 ||
        req.length > NET_LANE_PAYLOAD_BYTES ||
        !Number.isInteger(req.capacity) ||
        req.capacity < 0 ||
        req.capacity > NET_SCM_MAX_FD
      )
        return this.reply(req.id, EINVAL)
      client.receive = req
    }
    this.schedule(client)
  }

  private async file(req: Extract<LocalSocketRequest, { handle: string }>) {
    if (req.op === LocalOp.Release) {
      this.handles.delete(req.handle)
      await this.services.fs.closeTransferHandle(req.handle)
      return this.reply(req.id, 0)
    }
    const data = await this.services.fs.readTransferFile({
      id: req.handle,
      length: req.length,
      offset: req.offset,
    })
    this.post({ op: LocalOp.Reply, id: req.id, errno: 0, data })
  }

  private async send(client: Client, req: Send & { id: number }) {
    const { endpoint } = client
    const handles = req.handles ?? []
    if (handles.some((id) => !this.handles.has(id))) {
      client.send = undefined
      return this.reply(req.id, EBADF)
    }
    client.sending = true
    try {
      const result = handles.length
        ? await this.services.rights.send(endpoint, req.data, { handles }, () =>
            endpoint.fdsClosed ? EBADF : 0,
          )
        : endpoint.writeBytes(req.data)
      if (result.kind === SocketCallResult.Again) {
        if (endpoint.readiness().writable) this.schedule(client)
        return
      }
      client.send = undefined
      if (result.kind === SocketCallResult.Error) return this.reply(req.id, result.errno)
      this.post({ op: LocalOp.Reply, id: req.id, errno: 0, count: result.count })
    } finally {
      client.sending = false
      if (endpoint.fdsClosed && client.send) this.reply(req.id, EBADF)
    }
  }

  private async receive(client: Client, req: Receive & { id: number }) {
    const ep = client.endpoint
    if (!ep.queuedBytes && !isEndpointTerminal(ep)) return
    client.receive = undefined
    if (!ep.queuedBytes)
      return this.post({
        op: LocalOp.Reply,
        id: req.id,
        errno: ep.takeSoError(),
        data: new Uint8Array(),
      })
    if (!ep.rights?.pending)
      return this.post({
        op: LocalOp.Reply,
        id: req.id,
        errno: 0,
        data: ep.consumeBytes(req.length),
      })
    const capacity = Math.min(req.capacity, MAX_HANDLES - this.handles.size - this.reserved)
    this.reserved += capacity
    client.receiving = true
    try {
      const { data, result, truncated } = await ep.rights.receive(
        ep,
        req.length,
        false,
        capacity,
        false,
      )
      for (const handle of result.handles) this.handles.add(handle.id)
      this.post({
        op: LocalOp.Reply,
        id: req.id,
        errno: 0,
        data,
        handles: result.handles,
        truncated,
      })
    } finally {
      this.reserved -= capacity
      client.receiving = false
    }
  }

  private closeClient(client: Client) {
    client.stop()
    this.clients.delete(client.endpoint.id)
    this.ready.delete(client)
    if (client.receive) this.reply(client.receive.id, ECANCELED)
    if (client.send && !client.sending) this.reply(client.send.id, ECANCELED)
    this.services.sockets.onLastRef(client.endpoint.id)
  }

  async dispose() {
    this.closed = true
    this.unsubscribe()
    this.channel.port1.close()
    this.turns.port1.close()
    this.turns.port2.close()
    this.services.sockets.onLastRef(this.listener.id)
    for (const client of this.clients.values()) this.closeClient(client)
    await Promise.allSettled(this.pending)
    await Promise.all(Array.from(this.handles, (id) => this.services.fs.closeTransferHandle(id)))
    this.handles.clear()
  }
}

export async function bindLocal(
  services: SocketOpServices,
  options: LocalBind,
): Promise<RuntimeLocalListener> {
  const { sockets, fs } = services
  const { pid, uid, gid } = options.credentials
  if (
    !Number.isInteger(pid) ||
    pid < 0 ||
    pid > 0x7fffffff ||
    uid !== uid >>> 0 ||
    gid !== gid >>> 0 ||
    new TextEncoder().encode(options.name).length > NET_UNIX_PATH_MAX
  )
    throw new FilesystemError(EINVAL)
  if (!sockets.namespace.reservePathListener()) throw new FilesystemError(ENOBUFS)
  const listener = sockets.createSocket(NetDomain.UNIX, NetType.STREAM, NetProtocol.DEFAULT)
  if ("error" in listener) {
    sockets.namespace.releasePathListener()
    throw new FilesystemError(listener.error)
  }
  listener.localCredentials = Object.freeze({ pid, uid, gid })
  const bound = await fs.bindLocalSocket(options).catch((error) => {
    sockets.namespace.releasePathListener()
    sockets.onLastRef(listener.id)
    throw new FilesystemError(mapFsError(error))
  })
  try {
    const errno =
      sockets.bindUnixPath(listener, bound, options.name) || sockets.listen(listener, 64)
    if (errno) throw new FilesystemError(errno)
    const service = new LocalService(services, listener)
    let closing: Promise<void> | undefined
    const close = async () => {
      try {
        await service.dispose()
      } finally {
        await fs.rollbackSocketPath(bound.rollbackId)
      }
    }
    return Object.freeze({
      port: service.port,
      openFile: (directory: number, name: string) => service.openFile(directory, name),
      close: () => (closing ??= close()),
    })
  } catch (error) {
    sockets.onLastRef(listener.id)
    await fs.rollbackSocketPath(bound.rollbackId)
    throw error
  }
}
