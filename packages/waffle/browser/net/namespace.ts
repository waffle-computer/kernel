// The runtime's loopback network: listeners, connections, bound datagram ports and their quotas.
//
// Trust boundary: guests and their Workers are hostile, so nothing they send is believed unchecked.
// Page code is trusted, but its callbacks and the objects it passes in may throw, dispose the
// namespace or call back into it. The engine's own quotas hold when they do: listeners and
// reserved slots, socket records, Unix pairs, ports, stream credit and datagram queues. So every
// method that takes from one runs the caller's code first, then counts, then claims, with none of
// the caller's code between the count and the claim.
//
// A backlog belongs to its listener. `pending()` says how many connections it holds, and the engine
// asks right before each connect. A listener that connects to itself while it is handed a
// connection, before it has queued that one, can go one over its own limit. Every listener here
// queues the connection before it runs anyone else's code.
import {
  TCP_IN_USE,
  TCP_INVALID,
  TCP_NO_BUFFERS,
  TCP_PIPE,
  TCP_REFUSED,
  TCP_RESET,
} from "./tcp-status.js"
import {
  BacklogOutcome,
  IpFamily,
  TcpReplyCell,
  TcpReplyDone,
  type BacklogWake,
} from "./net-constants.js"
import { ERROR, UNSUPPORTED, type PeerAddr } from "./protocol.js"
import { acceptedAddress, loopbackAddress, tcpAddress } from "./address.js"
import { LoopbackSocket, type AllocateBytes, type SocketSink } from "./loopback-socket.js"
import { ECONNREFUSED, EADDRINUSE, ENOBUFS } from "./unix-status.js"
import { EINVAL, ENETDOWN } from "../../core/control/errno.js"
import { DatagramPort, type DatagramReceiver } from "./datagram-port.js"
import type { KernelSocketEndpoint } from "./endpoints.js"
import { NameHints } from "./name-hints.js"
import type { NetworkEgress } from "./outbound.js"
import { runAll, undoAfter } from "./run-all.js"

export { LoopbackSocket, type SocketSink }
export { TCP_IN_USE, TCP_REFUSED, TCP_PIPE, TCP_INVALID, TCP_RESET, TCP_NO_BUFFERS }
/** Shared pre-allocation backlog exhaustion sentinel (distinct from TCP_REFUSED / ECONNREFUSED). */
export const BACKLOG_FULL = -15

/** Live socket records: connected ends and bound datagram sockets share this budget. */
const SOCKET_RECORDS = 512
const PAIR_RECORDS = 2
/** Live TCP listeners, the reserved DNS port included. */
const TCP_LISTENERS = 1024
const FIRST_EPHEMERAL = 49152
const PORT_MAX = 65535
const EPHEMERAL_PORTS = PORT_MAX - FIRST_EPHEMERAL + 1

export interface TcpListener {
  owner: object
  handle: number
  local: PeerAddr
  /** Connections pending acceptance on this listener (including claimed-uncommitted entries). */
  pending?(): number
  /** Maximum pending queue depth enforced before allocating a loopback pair. */
  backlogLimit?: number
  /** When true on a wildcard IPv6 bind (`::`), IPv4 connects are refused. */
  v6only?: boolean
  /** `egress` is the record of the process whose `connect` made the connection, if any. */
  accept(
    peer: PeerAddr,
    local: PeerAddr,
    socket: LoopbackSocket,
    egress: NetworkEgress | undefined,
  ): void
}
type ListenerBinding = TcpListener & { generation?: number }
/** Backend node identity of a socket, scoped by the root of the path scope and mount key. */
export interface SocketKey {
  readonly rootIno: number
  readonly mountKey: number
  readonly ino: number
}
/** FIFO waiter queue shared by `KernelSocketEndpoint` and `NetHelper` Unix listeners. */
export class BacklogWaitQueue {
  private readonly waiters: Array<{
    readonly wake: (outcome: BacklogWake) => void
    settled: boolean
  }> = []

  get size(): number {
    return this.waiters.length
  }

  wait(wake: (outcome: BacklogWake) => void): () => void {
    const entry = { wake, settled: false }
    this.waiters.push(entry)
    return () => {
      if (entry.settled) return
      entry.settled = true
      const idx = this.waiters.indexOf(entry)
      if (idx >= 0) this.waiters.splice(idx, 1)
    }
  }

  wake(count: number): void {
    this.drain(BacklogOutcome.Space, count)
  }

  close(): void {
    this.drain(BacklogOutcome.Closed, Number.POSITIVE_INFINITY)
  }

  private drain(outcome: BacklogWake, limit: number): void {
    runAll("Waking backlog waiters failed", this.wakes(outcome, limit))
  }

  /** Takes each waiter as the one before it has run, so a waiter may still cancel a later one. */
  private *wakes(outcome: BacklogWake, limit: number): Generator<() => void> {
    let woken = 0
    while (woken < limit && this.waiters.length > 0) {
      const entry = this.waiters.shift()!
      if (entry.settled) continue
      entry.settled = true
      yield () => entry.wake(outcome)
      woken++
    }
  }
}

export interface PathListener {
  owner: object
  handle: number
  /** False while bound before `listen()`; omitted defaults to true for NetHelper listeners. */
  accepting?: boolean
  /** Max pending queue depth (clamped 1..64); omitted defaults to PATH_BACKLOG (64). */
  backlogLimit?: number
  /** Connections announced to the guest and not accepted yet (including claimed-uncommitted). */
  pending(): number
  accept(socket: LoopbackSocket, client?: KernelSocketEndpoint): void
  /** Subscribe to backlog space or listener close notifications (returns unsubscribe callback). */
  waitForBacklogSpace?(wake: (outcome: BacklogWake) => void): () => void
}
/**
 * One bound path or name. Its owner and handle are read as it binds. Each connect reads the rest
 * once and asks for the pending count last.
 */
interface PathBinding {
  readonly owner: object
  readonly handle: number
  readonly listener: PathListener
}
const pathBinding = (listener: PathListener): PathBinding => {
  const { owner, handle } = listener
  return { owner, handle, listener }
}
/** The kernel DNS forwarder's port on 127.0.0.1, reserved for UDP and TCP at creation. */
export const DNS_PORT = 53
const DNS_HOST = { address: "127.0.0.1", family: IpFamily.V4 } as const

/**
 * The forwarder behind the reserved DNS port. The first socket lane installs it; until then a
 * datagram to the port is dropped and a connection to it closed.
 */
export interface DnsService {
  /** One datagram from `binding`, sent by a process holding `egress`. */
  datagram(
    source: PeerAddr,
    bytes: Uint8Array,
    binding: DatagramPort,
    egress: NetworkEgress | undefined,
  ): void
  /** One connection, made by a process holding `egress`. */
  accept(socket: LoopbackSocket, egress: NetworkEgress | undefined): void
  /**
   * One query from inside the kernel, under `egress`: its response, or a SERVFAIL reply. Rejects
   * with the signal's reason once `signal` aborts, and when the forwarder is disposed.
   */
  query(
    message: Uint8Array,
    egress: NetworkEgress | undefined,
    signal: AbortSignal,
  ): Promise<Uint8Array>
  dispose(): void
}

/** Runtime-wide caps shared by pathname and abstract sockets. Unaccepted connections count as
 * pairs. */
const PATH_LISTENERS = 128
const PATH_PAIRS = 128
const PATH_BACKLOG = 64
const bindingKey = (key: SocketKey) => `${key.rootIno}:${key.mountKey}:${key.ino}`
/** The first ephemeral port from `start` on that is not `held`, or undefined when all are. */
function freePort(start: number, held: (port: number) => boolean): number | undefined {
  for (let offset = 0; offset < EPHEMERAL_PORTS; offset++) {
    const port = FIRST_EPHEMERAL + ((start - FIRST_EPHEMERAL + offset) % EPHEMERAL_PORTS)
    if (!held(port)) return port
  }
  return undefined
}
const afterPort = (port: number) => (port === PORT_MAX ? FIRST_EPHEMERAL : port + 1)
const validPort = (port: number) => Number.isInteger(port) && port >= 0 && port <= PORT_MAX

export interface NetNamespaceOptions {
  /** The monotonic millisecond clock name hints expire on; defaults to `performance.now`. */
  readonly now?: () => number
  /** Makes the buffers queued stream bytes and datagrams are held in. */
  readonly allocate?: AllocateBytes
}

const newBytes: AllocateBytes = (length) => new Uint8Array(length)

/**
 * The runtime's loopback network: listeners, connections and bound datagram ports. Once disposed
 * it refuses new ones. Each method reads a caller's fields once, before its last checks.
 */
export class NetNamespace {
  static async create(
    assertActive: () => void = () => {},
    options: NetNamespaceOptions = {},
  ): Promise<NetNamespace> {
    assertActive()
    const namespace = new NetNamespace(new NameHints(options.now), options.allocate ?? newBytes)
    namespace.reserveDns()
    return namespace
  }

  /**
   * `nameHints`: each egress record's address → name hints. The DNS forwarder writes them; TCP
   * connects and external datagrams read them.
   */
  private constructor(
    readonly nameHints: NameHints,
    private readonly allocate: AllocateBytes,
  ) {}
  private disposed = false
  private listeners = new Map<number, ListenerBinding>()
  /** Kernel services' TCP listeners: reachable, never in snapshots or previews. */
  private serviceListeners = new Map<number, ListenerBinding>()
  private dns: DnsService | undefined
  /**
   * Take UDP and TCP port 53 before any guest or helper can bind, so every bind of it on any
   * loopback alias, family or wildcard gets `EADDRINUSE`.
   */
  private reserveDns(): void {
    const receiver: DatagramReceiver = {
      sourceFor: (family, port) => {
        const seen = acceptedAddress(DNS_HOST, loopbackAddress({ address: "", family }))
        return seen && { ...seen, port }
      },
      readable: () => {},
      serve: (source, bytes, binding, egress) => this.dns?.datagram(source, bytes, binding, egress),
    }
    const owner = {}
    const udp = this.bindDatagram(DNS_HOST, DNS_PORT, receiver)
    if (typeof udp === "number")
      throw new Error("The network namespace could not reserve the DNS port")
    this.serviceListeners.set(DNS_PORT, {
      owner,
      handle: DNS_PORT,
      local: Object.freeze({ ...DNS_HOST, port: DNS_PORT }),
      generation: 0,
      accept: (_peer, _local, socket, egress) => {
        if (this.dns) this.dns.accept(socket, egress)
        else socket.close()
      },
    })
  }
  /** Install the forwarder that serves the reserved DNS port. Once per live namespace. */
  installDns(service: DnsService): void {
    if (this.disposed) throw new Error("The network namespace is disposed")
    if (this.dns) throw new Error("The DNS forwarder is already installed")
    this.dns = service
  }
  private nextListenerGeneration = 0
  private listenerRevision = 0
  private listenerObservationStopped = false
  private listenerEvents: EventTarget | undefined
  private listenerUpdateQueued = false
  private sockets = new Set<LoopbackSocket>()
  /** Live records: a closed end stays counted until its peer closes too. */
  private records = 0
  /** Ephemeral ports held by dialing ends. */
  private readonly dialing = new Set<number>()
  private nextPort = FIRST_EPHEMERAL
  /** Bound UDP sockets by port. */
  private readonly datagrams = new Map<number, DatagramPort>()
  private nextDatagramPort = FIRST_EPHEMERAL
  private bindings = new Map<string, PathBinding>()
  /** Abstract names, keyed by the exact string with its leading NUL. */
  private abstract = new Map<string, PathBinding>()
  /** Listener slots promised to binds still waiting on the filesystem. */
  private reservedListeners = 0
  private pathPairs = 0
  /** Take a listener slot before any FS work, so a refused bind creates nothing. */
  reservePathListener(): boolean {
    if (this.disposed || this.listenerSlots() >= PATH_LISTENERS) return false
    this.reservedListeners++
    return true
  }
  private listenerSlots(): number {
    return this.bindings.size + this.abstract.size + this.reservedListeners
  }
  releasePathListener(): void {
    this.reservedListeners--
  }
  /**
   * Consumes one reservation, also when it fails or throws. The FS created the node exclusively,
   * so a live key is a bug.
   */
  listenPath(key: SocketKey, listener: PathListener): number {
    let name: string
    let binding: PathBinding
    try {
      name = bindingKey(key)
      binding = pathBinding(listener)
    } finally {
      // Held until here, so that code run by those reads cannot take the slot.
      this.reservedListeners--
    }
    if (this.disposed) return ENETDOWN
    if (this.bindings.has(name)) return EADDRINUSE
    this.bindings.set(name, binding)
    return 0
  }
  unlistenPath(owner: object, handle: number): void {
    for (const [name, listener] of this.bindings)
      if (listener.owner === owner && listener.handle === handle) this.bindings.delete(name)
  }
  /** Synchronous: no filesystem work, so no reservation. */
  listenAbstract(name: string, listener: PathListener): number {
    const binding = pathBinding(listener)
    if (this.disposed) return ENETDOWN
    if (this.abstract.has(name)) return EADDRINUSE
    if (this.listenerSlots() >= PATH_LISTENERS) return ENOBUFS
    this.abstract.set(name, binding)
    return 0
  }
  /** The name is free again at once: abstract names leave nothing stale. */
  unlistenAbstract(owner: object, handle: number): void {
    for (const [name, listener] of this.abstract)
      if (listener.owner === owner && listener.handle === handle) this.abstract.delete(name)
  }
  /** `sink` is attached as `connect` attaches it. `endpoint` is the connecting socket, if a guest's. */
  connectPath(
    key: SocketKey,
    sink: SocketSink | undefined,
    endpoint?: KernelSocketEndpoint,
  ): LoopbackSocket | number {
    const name = bindingKey(key)
    return this.connectListener(() => this.bindings.get(name), sink, endpoint)
  }
  connectAbstract(
    name: string,
    sink: SocketSink | undefined,
    endpoint?: KernelSocketEndpoint,
  ): LoopbackSocket | number {
    return this.connectListener(() => this.abstract.get(name), sink, endpoint)
  }
  getPathListener(key: SocketKey): PathListener | undefined {
    return this.bindings.get(bindingKey(key))?.listener
  }
  getAbstractListener(name: string): PathListener | undefined {
    return this.abstract.get(name)?.listener
  }
  /** Allocate a connected loopback socket pair (used by POSIX `socketpair(AF_UNIX, SOCK_STREAM)`). */
  createPair(
    sinkA: SocketSink,
    sinkB: SocketSink,
  ): readonly [LoopbackSocket, LoopbackSocket] | number {
    if (this.disposed) return ENETDOWN
    const pair = this.pathPair()
    if (!pair) return ENOBUFS
    const [a, b] = pair
    a.receive(sinkA)
    b.receive(sinkB)
    return pair
  }
  /** Atomic: refusals and exhaustion allocate nothing. */
  private connectListener(
    find: () => PathBinding | undefined,
    sink: SocketSink | undefined,
    endpoint: KernelSocketEndpoint | undefined,
  ): LoopbackSocket | number {
    const binding = find()
    if (!binding) return ECONNREFUSED
    const { listener } = binding
    const { accepting, accept, backlogLimit = PATH_BACKLOG } = listener
    const pending = listener.pending()
    // That was the listener's own code, which may have closed it or this namespace.
    if (this.disposed || find() !== binding || accepting === false) return ECONNREFUSED
    if (pending >= backlogLimit) return BACKLOG_FULL
    const pair = this.pathPair()
    if (!pair) return ENOBUFS
    const [client, server] = pair
    const open = this.handOver(pair, sink, () => accept.call(listener, server, endpoint))
    return open ? client : ECONNREFUSED
  }
  /**
   * Give a listener its end of `pair`, and then `sink` the other: an attempt that fails tells it
   * nothing. False when the listener's code disposed the namespace, which closed the pair. When
   * either throws, nobody has the client's end, so both close and the error is reported with any
   * that closing them raised.
   */
  private handOver(
    pair: readonly [client: LoopbackSocket, server: LoopbackSocket],
    sink: SocketSink | undefined,
    accept: () => void,
  ): boolean {
    try {
      accept()
      if (sink && !this.disposed) pair[0].receive(sink)
    } catch (error) {
      const closes = pair.map((socket) => () => socket.close(true))
      undoAfter(error, "Accepting a connection failed", closes)
    }
    return !this.disposed
  }
  /** An addressless pair, counted against the pathname and abstract sockets' own cap too. */
  private pathPair(): readonly [LoopbackSocket, LoopbackSocket] | undefined {
    if (this.pathPairs >= PATH_PAIRS) return undefined
    const pair = this.pair(() => this.pathPairs--)
    if (pair) this.pathPairs++
    return pair
  }
  /** Two connected ends, or undefined with no records left. `closed` runs once both close. */
  private pair(
    closed: () => void = () => {},
    port?: number,
  ): readonly [LoopbackSocket, LoopbackSocket] | undefined {
    if (this.records + PAIR_RECORDS > SOCKET_RECORDS) return undefined
    this.records += PAIR_RECORDS
    let open = PAIR_RECORDS
    const pair = LoopbackSocket.pair((socket) => {
      this.sockets.delete(socket)
      if (port !== undefined && socket === pair[0]) this.dialing.delete(port)
      if (--open > 0) return
      this.records -= PAIR_RECORDS
      closed()
    }, this.allocate)
    for (const socket of pair) this.sockets.add(socket)
    return pair
  }
  /** The TCP listener a connection to `port` reaches, once it is listening. */
  private tcpListener(port: number): ListenerBinding | undefined {
    if (this.disposed) return undefined
    const listener = this.listeners.get(port) ?? this.serviceListeners.get(port)
    return listener?.generation === undefined ? undefined : listener
  }
  private tcpPortHeld(port: number): boolean {
    return this.listeners.has(port) || this.serviceListeners.has(port) || this.dialing.has(port)
  }
  listen(port: number, listener: TcpListener): number {
    const { local: given, ...rest } = listener
    const address = { ...given }
    if (this.disposed) return ERROR
    if (!validPort(port)) return TCP_INVALID
    const bound = port || freePort(FIRST_EPHEMERAL, (free) => this.tcpPortHeld(free))
    if (bound === undefined) return ERROR
    if (this.tcpPortHeld(bound)) return TCP_IN_USE
    if (this.listeners.size + this.serviceListeners.size >= TCP_LISTENERS) return ERROR
    const local = Object.freeze({ ...address, port: bound })
    this.listeners.set(bound, { ...rest, local })
    return bound
  }
  updateListener(
    local: PeerAddr,
    patch: { readonly backlogLimit?: number; readonly v6only?: boolean },
  ): boolean {
    const { backlogLimit, v6only } = patch
    const listener = this.listeners.get(local.port)
    if (listener?.local !== local) return false
    if (backlogLimit !== undefined) listener.backlogLimit = backlogLimit
    if (v6only !== undefined) listener.v6only = v6only
    return true
  }
  commitListener(local: PeerAddr): boolean {
    const listener = this.listeners.get(local.port)
    if (listener?.local !== local) return false
    if (listener.generation !== undefined) return true
    listener.generation = ++this.nextListenerGeneration
    this.listenersChanged()
    return true
  }
  activeListener(port: number) {
    if (this.listenerObservationStopped) return
    const listener = this.listeners.get(port)
    return listener?.generation === undefined ? undefined : listener
  }
  *activeListeners() {
    if (this.listenerObservationStopped) return
    for (const { owner, local, generation } of this.listeners.values())
      if (generation !== undefined) yield { owner, local, generation }
  }
  get revision(): number {
    return this.listenerRevision
  }
  subscribeListeners(callback: () => void): () => void {
    const events = (this.listenerEvents ??= new EventTarget())
    const listener = () => callback()
    events.addEventListener("change", listener)
    return () => events.removeEventListener("change", listener)
  }
  private listenersChanged(): void {
    if (!this.listenerObservationStopped) this.publishListenerChange()
  }
  stopListenerObservation(): void {
    if (this.listenerObservationStopped) return
    const published = !this.activeListeners().next().done
    this.listenerObservationStopped = true
    if (published) this.publishListenerChange()
  }
  private publishListenerChange(): void {
    this.listenerRevision++
    const events = this.listenerEvents
    if (!events || this.listenerUpdateQueued) return
    this.listenerUpdateQueued = true
    queueMicrotask(() => {
      this.listenerUpdateQueued = false
      events.dispatchEvent(new Event("change"))
    })
  }
  private removeListener(port: number, listener: ListenerBinding): void {
    if (this.listeners.delete(port) && listener.generation !== undefined) this.listenersChanged()
  }
  private clearListeners(): void {
    const hasActive = !this.activeListeners().next().done
    this.listeners.clear()
    if (hasActive) this.listenersChanged()
  }
  unlisten(owner: object, handle: number): void {
    for (const [port, listener] of this.listeners) {
      if (listener.owner !== owner || listener.handle !== handle) continue
      this.removeListener(port, listener)
    }
  }
  release(owner: object): void {
    for (const [port, listener] of this.listeners) {
      if (listener.owner !== owner) continue
      this.removeListener(port, listener)
    }
    for (const [name, listener] of this.bindings)
      if (listener.owner === owner) this.bindings.delete(name)
    for (const [name, listener] of this.abstract)
      if (listener.owner === owner) this.abstract.delete(name)
  }
  has(port: number): boolean {
    return this.listeners.get(port)?.generation !== undefined
  }
  address(port: number): PeerAddr | undefined {
    return this.listeners.get(port)?.local
  }
  /**
   * `sink` is attached once the listener has its end; without one the caller attaches its own to
   * the socket it gets. `egress` is the connecting process's record, handed to the listener with
   * the connection.
   */
  connect(
    port: number,
    sink: SocketSink | undefined,
    host?: string,
    sourceLocal?: PeerAddr,
    egress?: NetworkEgress,
  ): { socket: LoopbackSocket; port: number; local: PeerAddr; peer: PeerAddr } | number {
    const sourcePort = sourceLocal?.port
    const listener = this.tcpListener(port)
    if (!listener) return TCP_REFUSED
    const pending = listener.backlogLimit === undefined ? 0 : (listener.pending?.() ?? 0)
    // That was the listener's own code, which may have closed it or this namespace, or changed its
    // backlog limit.
    if (this.tcpListener(port) !== listener) return TCP_REFUSED
    const dialed = host === undefined ? listener.local : tcpAddress(host)
    if (listener.v6only && listener.local.address === "::" && dialed?.family === IpFamily.V4)
      return TCP_REFUSED
    if (listener.backlogLimit !== undefined && pending >= listener.backlogLimit) return BACKLOG_FULL
    if (sourcePort !== undefined && this.listeners.get(sourcePort)?.local !== sourceLocal)
      return TCP_INVALID
    // A host outside loopback: a socket bound here cannot reach it, and an unbound one may dial out.
    if (!dialed) return sourceLocal ? TCP_REFUSED : UNSUPPORTED
    const target = loopbackAddress(dialed)
    const seen = acceptedAddress(listener.local, target)
    if (!seen) return TCP_REFUSED
    const from = sourcePort ?? freePort(this.nextPort, (free) => this.tcpPortHeld(free))
    if (from === undefined) return ERROR
    const pair = this.pair(undefined, sourceLocal ? undefined : from)
    if (!pair) return ERROR
    if (!sourceLocal) {
      this.dialing.add(from)
      this.nextPort = afterPort(from)
    }
    const [client, server] = pair
    const accepted = { ...seen, port }
    const source = { ...seen, port: from }
    if (!this.handOver(pair, sink, () => listener.accept(source, accepted, server, egress)))
      return TCP_REFUSED
    return {
      socket: client,
      port: from,
      local: { ...target, port: from },
      peer: sourceLocal ? { ...target, port } : accepted,
    }
  }
  /**
   * Bind a UDP port, strict across loopback aliases, wildcards and families; port 0 picks an
   * ephemeral port. Returns the port or a WASI errno.
   */
  bindDatagram(
    local: Omit<PeerAddr, "port">,
    port: number,
    receiver: DatagramReceiver,
  ): DatagramPort | number {
    const given = { ...local }
    if (this.disposed) return ENETDOWN
    if (!validPort(port)) return EINVAL
    if (this.records >= SOCKET_RECORDS) return ENOBUFS
    const bound = port || freePort(this.nextDatagramPort, (free) => this.datagrams.has(free))
    // Linux reports ephemeral exhaustion as EADDRINUSE too.
    if (bound === undefined || this.datagrams.has(bound)) return EADDRINUSE
    if (!port) this.nextDatagramPort = afterPort(bound)
    const release = () => {
      this.datagrams.delete(bound)
      this.records--
    }
    const address = Object.freeze({ ...given, port: bound })
    const datagram = new DatagramPort(address, receiver, release, this.allocate)
    this.records++
    this.datagrams.set(bound, datagram)
    return datagram
  }
  /** The UDP binding that loopback traffic to `port` reaches, if any. */
  datagramTo(port: number): DatagramPort | undefined {
    return this.datagrams.get(port)
  }
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const sockets = Array.from(this.sockets, (socket) => () => socket.close())
    const ports = Array.from(this.datagrams.values(), (port) => () => port.close())
    runAll(
      "Disposing the network namespace failed",
      [() => this.dns?.dispose()].concat(sockets, ports, () => this.forgetListeners()),
    )
  }
  private forgetListeners(): void {
    this.clearListeners()
    this.serviceListeners.clear()
    this.listenerEvents = undefined
    this.bindings.clear()
    this.abstract.clear()
  }
}

/** Reply cells are private to one synchronous host call, never guest memory. */
export function tcpReply(reply: SharedArrayBuffer, status: number, value = 0): void {
  const cells = new Int32Array(reply)
  Atomics.store(cells, TcpReplyCell.Status, status)
  Atomics.store(cells, TcpReplyCell.Value, value)
  Atomics.store(cells, TcpReplyCell.Done, TcpReplyDone.Ready)
  Atomics.notify(cells, TcpReplyCell.Done)
}
