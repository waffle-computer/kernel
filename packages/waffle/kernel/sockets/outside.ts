/**
 * The way out of this system, and into it. Page code holds one end of these connections. Its sockets belong to a process
 * without a program, in the page or in a Worker, so programs talk to it as to each other: nothing here has a table of its
 * own, and when its Worker dies its sockets are closed like those of any process.
 */
import {
  netErrorErrno,
  type NetOutboundStream,
  type NetworkEgress,
} from "../../browser/net/outbound.ts"
import {
  type Kernel,
  Ready,
  Errno,
  I,
  NONE,
  P,
  PAGE_OWNER,
  PIPE_BASE,
  PROC_BASE,
  WOULD_BLOCK,
  type Settled,
  type UnderLock,
  Ctl,
  EpollBit,
  type Epolls,
  Socket as K,
  Domain,
  NetErrno,
  newAddress,
  newReceived,
  Shut,
  type Sockets,
  SocketType,
} from "../core.ts"
import { ECANCELED } from "../../core/control/errno.ts"
import { memoizeLoad } from "../../core/control/memoize-load.ts"
import { IpFamily, IPV4_BYTES } from "../../browser/net/net-constants.ts"
import { unmapped } from "../../browser/net/own-address.ts"
import { addedTo } from "../core-install.ts"
import { Lookout } from "../events/lookout.ts"
import { letGo, MOST_STALL_MS, opened, relay } from "./far-side.ts"
import type { Listening } from "./listening.ts"

const CHUNK = 65536
/** So much news is taken with the lock held once. */
const MOST_NEWS = 64
/** So long a listener waits after a table was full, and each time twice as long. */
const FIRST_PAUSE_MS = 5
const LAST_PAUSE_MS = 1_000
/** So often somebody who waits for another computer looks whether the program is still there. */
const LOOK_MS = 1_000
/** The same for the sender of a message. Nothing else says that it is gone. */
const LOOK_FOR_SENDER_MS = 250
/** A table is full, until somebody closes something. */
export const FULL: ReadonlySet<number> = new Set([
  Errno.MFILE,
  Errno.NFILE,
  Errno.NOMEM,
  Errno.NOSPC,
])
/** The user that Linux names when it doesn't know one. */
const NOBODY = 65_534
const ignore = (): void => {}

export class SocketError extends Error {
  constructor(readonly errno: number) {
    super(`errno ${errno}`)
  }
}

/** One end of a stream, for page code. */
export class Connection {
  private resume: (() => void) | undefined
  private isNew = false
  constructor(
    private readonly outside: Outside,
    readonly fd: number,
  ) {}

  /** Something happened to it. */
  tell(): void {
    const { resume } = this
    this.resume = undefined
    if (resume) resume()
    else this.isNew = true
  }
  /** Until something has happened that nobody has looked at. */
  async news(): Promise<void> {
    if (!this.isNew) await new Promise<void>((resolve) => (this.resume = resolve))
    this.isNew = false
  }
  /** The same, but no longer than this. */
  async newsWithin(ms: number): Promise<void> {
    const timer = setTimeout(() => this.tell(), ms)
    await this.news()
    clearTimeout(timer)
  }
  /** The next bytes, at most so many, or nothing when the other side has sent its last ones. */
  async read(most = CHUNK): Promise<Uint8Array<ArrayBuffer> | undefined> {
    const { outside } = this
    const { sockets, slot } = outside
    const into = outside.buffer.subarray(0, most)
    for (;;) {
      const [count, bytes] = await outside.on(this, (file) => {
        const count = sockets.read(slot, file, false, into, false)
        return [count, count > 0 ? into.slice(0, count) : undefined]
      })
      if (count >= 0) return bytes
      if (count !== -Errno.AGAIN) throw new SocketError(-count)
      await this.news()
    }
  }
  /** Until all of it has found room. */
  async write(bytes: Uint8Array): Promise<void> {
    for (let sent = 0; sent < bytes.length;) sent += await this.send(bytes.subarray(sent))
  }
  /** Until some of it has found room. Answers how many bytes that were. */
  send(bytes: Uint8Array): Promise<number> {
    const { sockets, slot } = this.outside
    return this.outside.wait(this, (file) => sockets.write(slot, file, true, bytes))
  }
  /** The other side finds the end after what was written. */
  async finish(): Promise<void> {
    await this.outside.on(this, (file) => this.outside.sockets.shutdown(file, Shut.WRITE))
  }
  /** Until the other side has closed it. Everything it sent was read. */
  async gone(): Promise<void> {
    await this.outside.watch(this, Ctl.MOD, Ready.Out)
    while (!(await this.outside.on(this, (file) => this.outside.isGone(file)))) await this.news()
  }
  /** Whether the other side is still there when `work` is over. The answer comes sooner when it leaves. Nobody may read meanwhile. */
  async outlasts(work: Promise<unknown>): Promise<boolean> {
    let isOver = false
    const over = (): void => {
      isOver = true
      this.tell()
    }
    work.then(over, over)
    for (;;) {
      await this.newsWithin(LOOK_MS)
      if (isOver) return true
      if (await this.outside.on(this, (file) => this.outside.isGone(file))) return false
    }
  }
  async close(): Promise<void> {
    await this.outside.close(this)
  }
}

/** A message, and the program that sent it. */
export interface Datagram extends Sender {
  readonly bytes: Uint8Array
  /** Where a program's own connections leave, if it has a way out. */
  readonly way: NetworkEgress | undefined
  /** False when more was sent than there was room for. */
  readonly isWhole: boolean
}
export type Sender = Pick<ReturnType<typeof newAddress>, "domain" | "port">

/** A server in here, as `listeningIn` finds it. Its number is never used again, so it tells it from one that has the port later. */
export type Server = Omit<Listening, "address">

/** The process at the other end. Its user and group are those that it has now. */
export interface Peer {
  readonly pid: number
  readonly uid: number
  readonly gid: number
  /** Which of its programs has connected: 1 is its first one. 0 for a child of `fork` that hadn't called `exec`. */
  readonly image: number
}

/** Where the addresses came from that programs connect to. */
export interface KnownNames {
  /** The names that `way` has heard this address for, the newest first. */
  namesOf(way: NetworkEgress, host: string): readonly string[] | undefined
}
/** The code of the name server. It is loaded when the first gateway can answer questions for names. */
export type NamesLoader = () => Promise<Pick<typeof import("./names.ts"), "serveNames">>
const loadNames: NamesLoader = () => import("./names.ts")

interface Gateway {
  readonly way: NetworkEgress
  /** It gets the connections that programs make to other computers. */
  readonly listener: Connection
}

/** Of one wait for the lock that begins now: whether it has lasted too long. A Worker may keep the lock for good. */
export type Patience = () => () => boolean
const endless: Patience = () => () => false

export class Outside {
  readonly buffer = new Uint8Array(CHUNK)
  private readonly open = new Map<number, Connection>()
  /** Who waits for anything that wakes the process, as for room in a pipe. */
  private woken: (() => void)[] = []
  /** Who can reach other computers, by the numbers that programs have. */
  private readonly ways = new Map<number, Gateway>()
  /** One for each thing that page code does for a program, to end it. */
  private readonly underWay = new Set<AbortController>()
  private names: KnownNames | undefined
  /** After a failure the next gateway begins again. */
  private readonly startNames: () => Promise<KnownNames>
  private readonly lookout: Lookout
  /** It waits for the lock. */
  private isAsking = false
  /** Its row may belong to another process from then on, so it leaves the tables alone. */
  private isStopped = false
  private constructor(
    readonly kernel: Kernel,
    readonly sockets: Sockets,
    private readonly epolls: Epolls,
    readonly slot: number,
    private readonly epoll: number,
    load: NamesLoader,
    private readonly patience: Patience,
    private readonly mostStall: number,
  ) {
    this.startNames = memoizeLoad(() => load().then(({ serveNames }) => serveNames(this)))
    const isPage = kernel.worker === PAGE_OWNER
    this.lookout = new Lookout(kernel.words, isPage ? this.wakeAt : kernel.workerWakeAt, () =>
      this.look(),
    )
    const others = kernel.onWake
    // A program in the same Worker has done something.
    if (!isPage)
      kernel.onWake = (woken) =>
        woken === slot && !this.isStopped ? queueMicrotask(() => this.look()) : others?.(woken)
  }
  static async start(
    kernel: Kernel,
    load = loadNames,
    patience = endless,
    mostStall = MOST_STALL_MS,
  ): Promise<Outside> {
    const { sockets, epolls } = addedTo(kernel)
    const slot = await changed(kernel, patience, () => kernel.createHost(kernel.worker))
    if (slot < 0) throw new SocketError(-slot)
    const epoll = await changed(kernel, patience, () => {
      const made = epolls.create(slot, true)
      if (made < 0) kernel.end(slot, 0)
      return made
    })
    if (epoll < 0) throw new SocketError(-epoll)
    return new Outside(kernel, sockets, epolls, slot, epoll, load, patience, mostStall)
  }
  /** Every connection that it holds is lost. */
  async stop(): Promise<void> {
    if (this.isStopped) return
    this.isStopped = true
    for (const each of this.underWay) each.abort()
    this.lookout.stop()
    const all = Array.from(this.open.values())
    this.open.clear()
    // When somebody keeps the lock, the system ends without this too.
    await whenTaken(this.kernel, this.patience, () => this.kernel.end(this.slot, 0))
    for (const connection of all) connection.tell()
    this.goOn()
  }

  // The tables. The page may not sleep, so it waits for the lock in its own way.

  /** `work` uses the tables, usually to make one change, and is done with them when it returns. */
  call<T>(work: UnderLock<T>): Promise<T> {
    return changed(this.kernel, this.patience, () => {
      if (this.isStopped) throw new SocketError(Errno.BADF)
      return work()
    })
  }
  /** The same for the open file of a connection, as long as it has one. Its descriptor may belong to another one later. */
  on<T>(connection: Connection, work: (file: number) => Settled<T>): Promise<T> {
    return this.call(() => {
      if (this.open.get(connection.fd) !== connection) throw new SocketError(Errno.BADF)
      return work(this.kernel.file(this.slot, connection.fd))
    })
  }
  /** The same for a call that may have to wait. Its errno is thrown. */
  async wait(connection: Connection, work: (file: number) => number): Promise<number> {
    for (;;) {
      const [result, seen] = await this.on(connection, (file) => [work(file), this.kernel.parkedAt])
      if (result >= 0) return result
      if (result !== WOULD_BLOCK) throw new SocketError(-result)
      if (Atomics.load(this.kernel.words, this.wakeAt) === seen)
        await new Promise<void>((resolve) => this.woken.push(resolve))
    }
  }
  private get wakeAt(): number {
    return PROC_BASE + this.slot * P.WORDS + P.Wake
  }
  isGone(file: number): boolean {
    const to = this.sockets.get(this.sockets.socketOf(file), K.Out) - 1
    return to < 0 || this.kernel.words[PIPE_BASE + to * I.WORDS + I.Readers] === 0
  }
  private goOn(): void {
    for (const go of this.woken.splice(0)) go()
  }
  /** It never waits here: with the lock taken, it asks for it and comes again. */
  private look(): void {
    if (this.handOut() || this.isAsking) return
    this.isAsking = true
    void this.kernel.mutex.again(() => {
      // Before the work, which may throw.
      this.isAsking = false
      if (this.handOut()) return true
      this.isAsking = true
      return undefined
    })
  }
  /** Hands out what has happened. False when somebody else has the lock. */
  private handOut(): boolean {
    this.goOn()
    if (this.isStopped) return true
    if (!this.kernel.mutex.tryTake()) return false
    const told: number[] = []
    const count = this.epolls.wait(
      this.slot,
      this.epoll,
      MOST_NEWS,
      false,
      (_, _events, fd) => told.push(fd),
      true,
    )
    for (const fd of told) this.open.get(fd)?.tell()
    if (count > 0) this.lookout.sooner()
    if (count === MOST_NEWS) queueMicrotask(() => this.look())
    return true
  }

  // Connections

  async watch(connection: Connection, how: Ctl, events: number): Promise<void> {
    const { fd } = connection
    // Nobody would ever hear of one that found no room in there.
    await this.must(connection, () =>
      this.epolls.control(this.slot, this.epoll, how, fd, events | EpollBit.ET, fd, 0),
    )
    this.look()
  }
  private async hold(fd: number): Promise<Connection> {
    const connection = new Connection(this, fd)
    this.open.set(fd, connection)
    try {
      await this.watch(connection, Ctl.ADD, Ready.In | Ready.End)
      return connection
    } catch (error) {
      await connection.close()
      throw error
    }
  }
  async close(connection: Connection): Promise<void> {
    if (this.open.get(connection.fd) !== connection) return
    this.open.delete(connection.fd)
    // The end of the process closes it too.
    await whenTaken(this.kernel, this.patience, () => {
      if (!this.isStopped) this.kernel.close(this.slot, connection.fd)
    })
    connection.tell()
    // Whoever waits for room in it would hear of that only at the next look.
    this.goOn()
  }
  async socket(type = SocketType.STREAM, domain = Domain.INET4): Promise<Connection> {
    const fd = await this.call(() => this.sockets.open(this.slot, domain, type, true, true))
    if (fd < 0) throw new SocketError(-fd)
    return this.hold(fd)
  }
  /** For a call that never waits. Its errno is thrown. */
  async must(connection: Connection, work: (file: number) => number): Promise<number> {
    const result = await this.on(connection, work)
    if (result < 0) throw new SocketError(-result)
    return result
  }
  /** The next connection that a listener has. */
  async accept(listener: Connection): Promise<Connection> {
    for (;;) {
      const fd = await this.on(listener, (file) =>
        this.sockets.accept(this.slot, file, false, true, true),
      )
      if (fd >= 0) return this.hold(fd)
      if (fd !== -Errno.AGAIN) throw new SocketError(-fd)
      await listener.news()
    }
  }
  /**
   * Hands every connection that a listener gets to `take`. When a table is full it tries again later, because those who wait
   * there still want an answer. Rejects when the listener is closed.
   */
  async acceptAll(listener: Connection, take: (connection: Connection) => void): Promise<never> {
    for (let pause = FIRST_PAUSE_MS; ;) {
      const connection = await this.accept(listener).catch(unlessFull)
      if (connection) {
        pause = FIRST_PAUSE_MS
        take(connection)
        continue
      }
      await listener.newsWithin(pause)
      pause = Math.min(2 * pause, LAST_PAUSE_MS)
    }
  }
  /** A server in here. `most` connections wait until it accepts them. */
  async listen(port: number, most: number): Promise<Connection> {
    const listener = await this.bound(SocketType.STREAM, port)
    return this.kept(listener, (file) => this.sockets.listen(file, most))
  }
  /**
   * The same behind the name of a file, which `place` makes: it writes the number that it is given into the file, and answers
   * the file's own. Whoever finds the file before this one listens is refused, as on Linux between `bind` and `listen`.
   */
  async listenAt(
    name: Uint8Array,
    most: number,
    place: (socket: number) => Promise<number>,
  ): Promise<Connection> {
    const { sockets } = this
    const listener = await this.socket(SocketType.STREAM, Domain.UNIX)
    try {
      const inode = await place(1 + (await this.on(listener, (file) => sockets.socketOf(file))))
      const address = { ...newAddress(), domain: Domain.UNIX, name, inode }
      await this.must(listener, (file) => sockets.bind(file, address))
      await this.must(listener, (file) => sockets.listen(file, most))
      return listener
    } catch (error) {
      await listener.close()
      throw error
    }
  }
  /** What programs in here send to this port without a connection. */
  datagrams(port: number): Promise<Connection> {
    return this.bound(SocketType.DGRAM, port)
  }
  private async bound(type: SocketType, port: number): Promise<Connection> {
    const socket = await this.socket(type)
    return this.kept(socket, (file) => this.sockets.bind(file, { ...newAddress(), port }, false))
  }
  /** The socket after this step, or nothing: a socket that is no use is given back. */
  private async kept(socket: Connection, step: (file: number) => number): Promise<Connection> {
    try {
      await this.must(socket, step)
      return socket
    } catch (error) {
      await socket.close()
      throw error
    }
  }
  /** The next message, with at most as many bytes as `into` has room for. */
  async receive(socket: Connection, into: Uint8Array): Promise<Datagram> {
    const from = newReceived()
    for (;;) {
      const count = await this.on(socket, (file) =>
        this.sockets.receive(this.slot, file, false, into, false, from),
      )
      if (count >= 0) {
        const { domain, port, pid, length } = from
        const bytes = into.slice(0, count)
        return { domain, port, bytes, way: this.wayOf(pid), isWhole: length === count }
      }
      if (count !== -Errno.AGAIN) throw new SocketError(-count)
      await socket.news()
    }
  }
  /** Whether the socket that sent a message is still there when `work` is over. The answer comes sooner when it is closed. */
  async outlasts({ port }: Sender, work: Promise<unknown>): Promise<boolean> {
    while (!(await endsWithin(work, LOOK_FOR_SENDER_MS))) {
      const isThere = await this.call(() => this.sockets.atPort(port, SocketType.DGRAM) !== NONE)
      if (!isThere) return false
    }
    return true
  }
  /** Nobody hears of it when the message is lost. */
  async send(socket: Connection, bytes: Uint8Array, { domain, port }: Sender): Promise<void> {
    const to = { ...newAddress(), domain, port }
    await this.on(socket, (file) => this.sockets.send(this.slot, file, bytes, to))
  }

  /**
   * Whether a connection to its port reaches it. Two servers can have one port, also of different families, and the kernel
   * takes the first one then. Without the lock the answer is only true for the moment.
   */
  isListening({ port, number }: Server): boolean {
    return this.sockets.listeners().find((one) => one.port === port)?.number === number
  }
  /**
   * A connection to this server and to no other, also when another one has its port by then. It has the family of the server:
   * on Linux, one of IPv4 doesn't reach a server that is only at `::1`. `onSocket` gets it before anybody has answered, and
   * may close it.
   */
  async dial(
    server: Server,
    onSocket: (connection: Connection) => void = ignore,
  ): Promise<Connection> {
    const domain = server.family === IpFamily.V6 ? Domain.INET6 : Domain.INET4
    const to = { ...newAddress(), domain, port: server.port }
    const connection = await this.socket(SocketType.STREAM, domain)
    try {
      onSocket(connection)
      await this.wait(connection, (file) =>
        this.isListening(server)
          ? this.sockets.connect(this.slot, file, to, false)
          : -NetErrno.CONNREFUSED,
      )
      return connection
    } catch (error) {
      await connection.close()
      throw error
    }
  }

  /**
   * The name server comes when it is needed. It must import nothing of the kernel but types: a bundler that makes one file
   * would otherwise wrap everything that both use, and all calls would be slower.
   *
   * `way` makes the connections to other computers for every process that has the number this answers. If it can also
   * answer questions for names, there is a name server from then on.
   */
  async gateway(way: NetworkEgress): Promise<number> {
    if (way.resolve) this.names = await this.startNames()
    const listener = await this.socket()
    const number = await this.on(listener, (file) => this.sockets.openGateway(file))
    this.ways.set(number, { way, listener })
    const take = (inner: Connection): void =>
      void this.endable((abort) => this.carry(inner, way, abort)).catch(ignore)
    void this.acceptAll(listener, take).catch(ignore)
    return number
  }
  /** Nobody makes new connections through it any more. Those that are there go on. */
  async closeGateway(number: number): Promise<void> {
    const gateway = this.ways.get(number)
    this.ways.delete(number)
    if (gateway) await this.close(gateway.listener)
  }
  /** The way of the program at the other end. */
  async wayOfPeer(connection: Connection): Promise<NetworkEgress | undefined> {
    return this.wayOf(await this.on(connection, (file) => this.peerPid(file)))
  }
  /** Who has connected. Of the process the kernel remembers only the number, so of one that has ended already nobody knows the user. */
  peerOf(connection: Connection): Promise<Peer> {
    const { kernel } = this
    return this.on(connection, (file) => {
      const pid = this.peerPid(file)
      const image = this.sockets.get(this.sockets.socketOf(file), K.PeerImage)
      const slot = kernel.find(pid)
      if (slot === NONE) return { pid, uid: NOBODY, gid: NOBODY, image }
      return { pid, uid: kernel.proc(slot, P.Uid), gid: kernel.proc(slot, P.Gid), image }
    })
  }
  private peerPid(file: number): number {
    return this.sockets.get(this.sockets.socketOf(file), K.PeerPid)
  }
  /** The way of a process, if it has one and is still there. */
  private wayOf(pid: number): NetworkEgress | undefined {
    const slot = this.kernel.find(pid)
    return slot === NONE ? undefined : this.ways.get(this.kernel.proc(slot, P.Gateway))?.way
  }
  /** Does something for a program, with a controller that ends it. `stop` uses that too. */
  async endable<T>(work: (abort: AbortController) => Promise<T>): Promise<T> {
    const abort = new AbortController()
    if (this.isStopped) abort.abort()
    this.underWay.add(abort)
    try {
      return await work(abort)
    } finally {
      this.underWay.delete(abort)
    }
  }
  /** One connection to another computer, from the program's `connect` to its end. Whatever breaks it is a reset for both sides. */
  private async carry(
    inner: Connection,
    way: NetworkEgress,
    abort: AbortController,
  ): Promise<void> {
    // Before it is connected the program can send nothing, so all there may be to read is that it has given up.
    const first = inner.read()
    let isOpen = false
    const givenUp = (): void => void (isOpen || abort.abort())
    void first.then(givenUp, givenUp)
    try {
      const outer = await this.reach(inner, way, abort.signal)
      isOpen = true
      if (outer) await relay(inner, outer, first, abort, this.mostStall)
    } finally {
      await inner.close()
      abort.abort()
    }
  }
  /** Makes the connection and says so to the program, or why it can't. */
  private async reach(
    inner: Connection,
    way: NetworkEgress,
    signal: AbortSignal,
  ): Promise<NetOutboundStream | undefined> {
    const target = await this.on(inner, (file) => {
      const socket = this.sockets.socketOf(file)
      return {
        host: hostText(this.sockets.nameOf(socket).slice()),
        port: this.sockets.get(socket, K.Port),
      }
    })
    const names = this.names?.namesOf(way, target.host)
    let outer: NetOutboundStream | undefined
    let errno = way.connect ? 0 : NetErrno.NETUNREACH
    try {
      if (way.connect)
        outer = await opened(way.connect, names ? { ...target, names } : target, signal)
    } catch (error) {
      errno = netErrorErrno((error as { code?: string } | undefined)?.code)
    }
    const settled = await this.on(inner, (file) => this.sockets.settle(file, errno))
    if (settled === 0) return outer
    // The program has closed it meanwhile.
    if (outer) letGo(outer)
    return undefined
  }
}

/** Whether `work` is over after this time, in whichever way. The answer comes as soon as it is. */
function endsWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>()
  const timer = setTimeout(() => resolve(false), ms)
  const over = (): void => {
    clearTimeout(timer)
    resolve(true)
  }
  work.then(over, over)
  return promise
}
/** Makes one change of the tables as soon as nobody else has their lock. Nothing when that took too long. */
function whenTaken<T>(
  kernel: Kernel,
  patience: Patience,
  work: UnderLock<T>,
): Promise<{ readonly answer: T } | undefined> {
  return kernel.whenTaken(() => ({ answer: work() }), undefined, patience())
}
/** The same for a caller who needs the answer. */
async function changed<T>(kernel: Kernel, patience: Patience, work: UnderLock<T>): Promise<T> {
  const done = await whenTaken(kernel, patience, work)
  if (!done) throw new SocketError(ECANCELED)
  return done.answer
}
/** Nothing in place of a connection when a table was full. */
function unlessFull(error: unknown): undefined {
  if (!(error instanceof SocketError) || !FULL.has(error.errno)) throw error
}
/** An address in the way that people write it. One of the old kind stays one when a program wraps it into a new one. */
export function hostText(host: Uint8Array): string {
  const plain = unmapped(host)
  if (plain.length === IPV4_BYTES) return plain.join(".")
  const view = new DataView(host.buffer, host.byteOffset, host.byteLength)
  const groups = Array.from({ length: host.length / 2 }, (_, i) =>
    view.getUint16(i * 2).toString(16),
  )
  return new URL(`http://[${groups.join(":")}]/`).hostname.slice(1, -1)
}
