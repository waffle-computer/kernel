import { MessageChannelConstructor } from "../../proc/intrinsics/host.js"
import { EBADF, EAGAIN, EINVAL, ENOBUFS, ECANCELED } from "../../core/control/errno.js"
import { FilesystemError } from "../../core/filesystem.js"
import type {
  LocalBind,
  PeerCredentials,
  ReceivedTransfer,
  TransferPipe,
  TransferPipeIO,
} from "../../vfs/worker/protocol.js"
import {
  NetDomain,
  NetProtocol,
  NetType,
  type KernelSocketEndpoint,
  type SendResult,
} from "./endpoints.js"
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
  RetainFile: "retainReadFileHandle",
  CloseFile: "closeReadFileHandle",
  CreatePipe: "createPipe",
  ReadPipe: "readPipe",
  WritePipe: "writePipe",
  CancelPipe: "cancelPipe",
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
  | { readonly op: typeof LocalOp.RetainFile; readonly handle: string }
  | { readonly op: typeof LocalOp.CloseFile; readonly file: number }
  | { readonly op: typeof LocalOp.CreatePipe }
  | { readonly op: typeof LocalOp.ReadPipe; readonly handle: string; readonly maxBytes: number }
  | { readonly op: typeof LocalOp.WritePipe; readonly handle: string; readonly data: Uint8Array }
  | { readonly op: typeof LocalOp.CancelPipe; readonly request: number }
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
      /**
       * The connecting image's generation at connect time, as `DisplayGpuClient.generation`
       * reports it. Absent for a fork child before exec.
       */
      readonly generation?: number
      /** Whether that image held an unrevoked graphics session grant at connect time. */
      readonly graphicsEligible?: boolean
    }
  | {
      readonly op: typeof LocalOp.Reply
      readonly id: number
      readonly errno: number
      readonly data?: Uint8Array
      readonly file?: number
      readonly pipe?: TransferPipe
      readonly count?: number
      readonly handles?: ReceivedTransfer["handles"]
      readonly truncated?: boolean
    }

export interface RuntimeLocalListener {
  /** Transfer to the trusted service. Requests and replies carry no runtime objects. */
  readonly port: MessagePort
  /** Open one regular file read-only for this service, relative to a host lease. */
  openFile(directory: number, name: string): Promise<string>
  /** Create an immutable, sealed, read-only memfd transfer handle for this service. */
  createMemfd(bytes: Uint8Array, options?: { readonly name?: string }): Promise<string>
  /** Duplicate a received regular file for readRects, independent of release(). */
  retainReadFileHandle(handle: string): Promise<number>
  closeReadFileHandle(file: number): Promise<void>
  /** Both ends are transfer IDs usable in send. Release the local copy after sending. */
  createPipe(): Promise<TransferPipe>
  /** One short read, up to 64 KiB. An empty result means EOF. */
  readPipe(handle: string, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array>
  /** One short write of a nonempty chunk of at most 64 KiB. Returns bytes accepted. */
  writePipe(handle: string, data: Uint8Array, signal?: AbortSignal): Promise<number>
  release(handle: string): Promise<void>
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
  private readonly pending = new Set<Promise<unknown>>()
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

  private readonly files = new Set<number>()
  private readonly stopping = new AbortController()
  private readonly requests = new Map<number, AbortController>()

  private require(id: string) {
    if (this.closed || !this.handles.has(id)) throw new FilesystemError(EBADF)
  }

  private async track<T>(task: Promise<T>) {
    this.pending.add(task)
    try {
      return await task
    } catch (error) {
      if (error instanceof FilesystemError) throw error
      throw new FilesystemError(mapFsError(error))
    } finally {
      this.pending.delete(task)
    }
  }

  private get available() {
    return MAX_HANDLES - this.handles.size - this.files.size - this.reserved
  }

  private async acquire<T>(slots: number, open: () => Promise<T>, keep: (result: T) => void) {
    if (this.closed) throw new FilesystemError(EBADF)
    if (this.available < slots) throw new FilesystemError(ENOBUFS)
    this.reserved += slots
    let reserved = true
    const releaseReservation = () => {
      if (!reserved) return
      reserved = false
      this.reserved -= slots
    }
    try {
      const result = await this.track(
        open().then((value) => {
          keep(value)
          releaseReservation()
          return value
        }),
      )
      if (this.closed) throw new FilesystemError(ECANCELED)
      return result
    } finally {
      releaseReservation()
    }
  }

  openFile(directory: number, name: string) {
    return this.acquire(
      1,
      () =>
        this.services.fs.openTransferFile({
          directory,
          name,
          credentials: this.listener.localCredentials!,
        }),
      (id) => this.handles.add(id),
    )
  }

  async createMemfd(bytes: Uint8Array, options?: { readonly name?: string }) {
    if (!(bytes instanceof Uint8Array)) throw new FilesystemError(EINVAL)
    const name = options?.name
    if (name !== undefined && typeof name !== "string") throw new FilesystemError(EINVAL)
    const copy = new Uint8Array(bytes)
    return this.acquire(
      1,
      () =>
        this.services.fs.createTransferMemfd(
          name === undefined ? { bytes: copy } : { bytes: copy, name },
        ),
      (id) => this.handles.add(id),
    )
  }

  async retainReadFileHandle(handle: string) {
    this.require(handle)
    return this.acquire(
      1,
      () => this.services.fs.retainTransferFile(handle, (file) => this.files.delete(file)),
      (file) => this.files.add(file),
    )
  }

  async closeReadFileHandle(file: number) {
    if (this.closed || !this.files.delete(file)) throw new FilesystemError(EBADF)
    await this.track(this.services.fs.closeReadFileHandle(file))
  }

  createPipe() {
    return this.acquire(
      2,
      () => this.services.fs.createTransferPipe(),
      ({ read, write }) => {
        this.handles.add(read)
        this.handles.add(write)
      },
    )
  }

  async release(id: string) {
    this.require(id)
    this.handles.delete(id)
    await this.track(this.services.fs.closeTransferHandle(id))
  }

  private async io(req: TransferPipeIO, signal?: AbortSignal) {
    this.require(req.id)
    const length = "length" in req ? req.length : req.data.byteLength
    if (!Number.isSafeInteger(length) || length <= 0 || length > NET_LANE_PAYLOAD_BYTES)
      throw new FilesystemError(EINVAL)
    const stop = signal ? AbortSignal.any([signal, this.stopping.signal]) : this.stopping.signal
    if (stop.aborted) throw new FilesystemError(ECANCELED)
    const { id, token } = req
    const cancel = () => {
      void this.services.fs.cancelTransferPipe({ id, token }).catch(() => {})
    }
    stop.addEventListener("abort", cancel, { once: true })
    try {
      return await this.track(this.services.fs.transferPipe(req))
    } finally {
      stop.removeEventListener("abort", cancel)
    }
  }

  async readPipe(id: string, length: number, signal?: AbortSignal) {
    const result = await this.io({ id, length, token: crypto.randomUUID() }, signal)
    if (typeof result === "number") throw new FilesystemError(EINVAL)
    return result
  }

  async writePipe(id: string, data: Uint8Array, signal?: AbortSignal) {
    if (!(data instanceof Uint8Array) || data.length > NET_LANE_PAYLOAD_BYTES)
      throw new FilesystemError(EINVAL)
    // Never clone an arbitrary backing buffer behind a small subarray.
    const result = await this.io(
      { id, data: new Uint8Array(data), token: crypto.randomUUID() },
      signal,
    )
    if (typeof result !== "number") throw new FilesystemError(EINVAL)
    return result
  }

  private post(reply: LocalSocketEvent) {
    this.channel.port1.postMessage(reply)
  }

  private reply(id: number, errno: number) {
    this.post({ op: LocalOp.Reply, id, errno })
  }

  private run(id: number, task: Promise<void>) {
    const work = task
      .catch((error) =>
        this.reply(id, error instanceof FilesystemError ? error.errno : mapFsError(error)),
      )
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
    this.post({
      op: LocalOp.Accepted,
      client: endpoint.id,
      credentials: endpoint.peerCredentials,
      ...endpoint.peerImage,
    })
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
    if (!("client" in req)) return this.run(req.id, this.operation(req))
    const client = this.clients.get(req.client)
    if (!client) return this.reply(req.id, EBADF)
    if (req.op === LocalOp.Close) {
      this.closeClient(client)
      return this.reply(req.id, 0)
    }
    if (req.op === LocalOp.Send) {
      if (client.sending || client.send) return this.reply(req.id, EAGAIN)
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

  private async operation(req: Exclude<LocalSocketRequest, { client: number }>) {
    const reply = { op: LocalOp.Reply, id: req.id, errno: 0 } as const
    switch (req.op) {
      case LocalOp.Release:
        await this.release(req.handle)
        return this.post(reply)
      case LocalOp.RetainFile:
        return this.post({ ...reply, file: await this.retainReadFileHandle(req.handle) })
      case LocalOp.CloseFile:
        await this.closeReadFileHandle(req.file)
        return this.post(reply)
      case LocalOp.CreatePipe:
        return this.post({ ...reply, pipe: await this.createPipe() })
      case LocalOp.CancelPipe:
        this.requests.get(req.request)?.abort()
        return this.post(reply)
      case LocalOp.ReadPipe:
      case LocalOp.WritePipe:
        return this.pipeOperation(req, reply)
      case LocalOp.Read: {
        this.require(req.handle)
        const data = await this.services.fs.readTransferFile({
          id: req.handle,
          length: req.length,
          offset: req.offset,
        })
        this.post({ ...reply, data })
      }
    }
  }

  private async pipeOperation(
    req: Extract<LocalSocketRequest, { op: typeof LocalOp.ReadPipe | typeof LocalOp.WritePipe }>,
    reply: { readonly op: typeof LocalOp.Reply; readonly id: number; readonly errno: 0 },
  ) {
    if (this.requests.has(req.id)) return this.reply(req.id, EAGAIN)
    const controller = new AbortController()
    this.requests.set(req.id, controller)
    try {
      const fields =
        req.op === LocalOp.ReadPipe
          ? { data: await this.readPipe(req.handle, req.maxBytes, controller.signal) }
          : { count: await this.writePipe(req.handle, req.data, controller.signal) }
      this.post({ ...reply, ...fields })
    } finally {
      this.requests.delete(req.id)
    }
  }

  private async send(client: Client, req: Send & { id: number }) {
    const { endpoint } = client
    const handles = req.handles ?? []
    if (handles.some((id) => !this.handles.has(id))) {
      client.send = undefined
      return this.reply(req.id, EBADF)
    }
    client.sending = true
    let keepPending = false
    try {
      const result = handles.length
        ? await this.services.rights.send(endpoint, req.data, { handles }, () =>
            endpoint.fdsClosed ? EBADF : 0,
          )
        : endpoint.writeBytes(req.data)
      keepPending = this.finishSend(client, req.id, result)
    } finally {
      client.sending = false
      if (!keepPending) client.send = undefined
    }
  }

  private finishSend(client: Client, id: number, result: SendResult): boolean {
    const { endpoint } = client
    if (result.kind === SocketCallResult.Again && !endpoint.fdsClosed) {
      if (endpoint.readiness().writable) this.schedule(client)
      return true
    }
    client.send = undefined
    if (result.kind === SocketCallResult.Again) {
      this.reply(id, EBADF)
      return false
    }
    if (result.kind === SocketCallResult.Error) {
      this.reply(id, result.errno)
      return false
    }
    this.post({ op: LocalOp.Reply, id, errno: 0, count: result.count })
    return false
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
    const capacity = Math.min(req.capacity, Math.max(0, this.available))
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
    if (client.receive) {
      const { id } = client.receive
      client.receive = undefined
      this.reply(id, ECANCELED)
    }
    if (client.send && !client.sending) {
      const { id } = client.send
      client.send = undefined
      this.reply(id, ECANCELED)
    }
    this.services.sockets.onLastRef(client.endpoint.id)
  }

  async dispose() {
    this.closed = true
    this.unsubscribe()
    this.stopping.abort()
    this.turns.port1.close()
    this.turns.port2.close()
    this.services.sockets.onLastRef(this.listener.id)
    for (const client of this.clients.values()) this.closeClient(client)
    await Promise.allSettled(this.pending)
    this.channel.port1.close()
    await Promise.all(
      Array.from(this.handles, (id) => this.services.fs.closeTransferHandle(id)).concat(
        Array.from(this.files, (file) => this.services.fs.closeReadFileHandle(file)),
      ),
    )
    this.files.clear()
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
      createPipe: () => service.createPipe(),
      readPipe: service.readPipe.bind(service),
      writePipe: service.writePipe.bind(service),
      release: service.release.bind(service),
      retainReadFileHandle: service.retainReadFileHandle.bind(service),
      closeReadFileHandle: service.closeReadFileHandle.bind(service),
      openFile: (directory: number, name: string) => service.openFile(directory, name),
      createMemfd: (bytes: Uint8Array, options?: { readonly name?: string }) =>
        service.createMemfd(bytes, options),
      close: () => (closing ??= close()),
    })
  } catch (error) {
    sockets.onLastRef(listener.id)
    await fs.rollbackSocketPath(bound.rollbackId)
    throw error
  }
}
