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
  Option,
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
import type { PageCore } from "../core/page.ts"
import type { SocketLook } from "../core/host-calls.ts"
import { type Arrived, type Here, SocketsInRust } from "../core/sockets-in-rust.ts"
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
/** What a connection is watched for. Whether there is room, whoever waits for that asks itself. */
const NEWS = Ready.In | Ready.End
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
    for (;;) {
      const came = await this.outside.read(this, Math.min(most, CHUNK))
      if (typeof came !== "number") return came
      if (came === 0) return undefined
      if (came !== -Errno.AGAIN) throw new SocketError(-came)
      await this.news()
    }
  }
  /** Until all of it has found room. */
  async write(bytes: Uint8Array): Promise<void> {
    for (let sent = 0; sent < bytes.length;) sent += await this.send(bytes.subarray(sent))
  }
  /** Until some of it has found room. Answers how many bytes that were. */
  send(bytes: Uint8Array): Promise<number> {
    return this.outside.write(this, bytes)
  }
  /** The other side finds the end after what was written. */
  async finish(): Promise<void> {
    await this.outside.finish(this)
  }
  /** Until the other side has closed it. Everything it sent was read. */
  async gone(): Promise<void> {
    await this.outside.watch(this, Ctl.MOD, Ready.Out)
    while (!(await this.outside.factsOf(this)).isGone) await this.news()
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
      if ((await this.outside.factsOf(this)).isGone) return false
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
export type Sender = Here

/** A server in here, as `listeningIn` finds it. Its number is never used again, so it tells it from one that has the port later. */
export type Server = Omit<Listening, "address">

/** The process at the other end. Its user and group are those that it has now. `image` stays what it was. */
export type Peer = Pick<SocketLook, "pid" | "uid" | "gid" | "image">
/** One call: in Rust, or with the open file in TypeScript when Rust answers nothing. Both take the lock by themselves. */
type InRust<T> = (rust: SocketsInRust) => T | undefined
type InTypeScript<T> = (file: number) => Settled<T>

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
export interface OutsideOptions {
  readonly load?: NamesLoader
  readonly patience?: Patience
  /** See `MOST_STALL_MS`. */
  readonly mostStall?: number
  /** The page's calls in Rust. A Worker has none, nor has a system whose core is in TypeScript. */
  readonly core?: PageCore | undefined
}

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
    private readonly rust: SocketsInRust | undefined,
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
    { load = loadNames, patience = endless, mostStall = MOST_STALL_MS, core }: OutsideOptions = {},
  ): Promise<Outside> {
    const { sockets, epolls } = addedTo(kernel)
    const slot = await answered(whenFree(kernel, patience, () => kernel.createHost(kernel.worker)))
    if (slot < 0) throw new SocketError(-slot)
    const epoll = await answered(
      whenFree(kernel, patience, () => {
        const made = epolls.create(slot, true)
        if (made < 0) kernel.end(slot, 0)
        return made
      }),
    )
    if (epoll < 0) throw new SocketError(-epoll)
    const rust = core && new SocketsInRust(core, slot)
    return new Outside(kernel, sockets, epolls, slot, epoll, load, patience, mostStall, rust)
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
    await whenFree(this.kernel, this.patience, () => this.kernel.end(this.slot, 0))
    for (const connection of all) connection.tell()
    this.goOn()
  }

  // The tables. The page may not sleep, so it waits for the lock in its own way.

  /** Makes a call that takes the lock by itself, and makes it again as long as somebody else has the lock. */
  private call<T>(work: UnderLock<T>): Promise<T> {
    return answered(whenFree(this.kernel, this.patience, this.unlessStopped(work)))
  }
  private unlessStopped<T>(work: UnderLock<T>): UnderLock<T> {
    return () => {
      if (this.isStopped) throw new SocketError(Errno.BADF)
      return work()
    }
  }
  /** The same for a connection, as long as it is open. Its descriptor may belong to another one later. */
  private async on<T>(
    connection: Connection,
    inRust: InRust<T>,
    work: InTypeScript<T>,
  ): Promise<T> {
    const { rust } = this
    const answer = rust && (await this.call(() => this.asked(connection, rust, inRust)))
    if (answer) return answer.answer
    return this.locked(() => {
      this.mustBeOpen(connection)
      return work(this.kernel.file(this.slot, connection.fd))
    })
  }
  /** In TypeScript, a call may look first and make its change then. So it has the lock from the beginning. */
  private async locked<T>(work: UnderLock<T>): Promise<T> {
    const { kernel, patience } = this
    const whole = this.unlessStopped(() => ({ answer: work() }))
    return (await answered(kernel.whenTaken(whole, undefined, patience()))) as T
  }
  /** Nothing when TypeScript has to make the call. */
  private asked<T>(
    connection: Connection,
    rust: SocketsInRust,
    inRust: InRust<T>,
  ): { readonly answer: T } | undefined {
    this.mustBeOpen(connection)
    const answer = inRust(rust)
    return answer === undefined ? undefined : { answer }
  }
  private mustBeOpen(connection: Connection): void {
    if (this.open.get(connection.fd) !== connection) throw new SocketError(Errno.BADF)
  }
  /** The same for a call that answers an errno, which is thrown. */
  private async must(
    connection: Connection,
    inRust: InRust<number>,
    work: InTypeScript<number>,
  ): Promise<number> {
    const result = await this.on(connection, inRust, work)
    if (result < 0) throw new SocketError(-result)
    return result
  }
  /** The same for one that may have to wait. */
  private async wait(
    connection: Connection,
    inRust: InRust<number>,
    work: InTypeScript<number>,
  ): Promise<number> {
    const { words } = this.kernel
    for (;;) {
      // Whatever wakes the process after this look may be what the call waits for.
      const seen = Atomics.load(words, this.wakeAt)
      const result = await this.on(connection, inRust, work)
      if (result >= 0) return result
      if (result !== WOULD_BLOCK) throw new SocketError(-result)
      if (Atomics.load(words, this.wakeAt) === seen)
        await new Promise<void>((resolve) => this.woken.push(resolve))
    }
  }
  private get wakeAt(): number {
    return PROC_BASE + this.slot * P.WORDS + P.Wake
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
    const errno = await this.call(() => {
      this.mustBeOpen(connection)
      return this.epolls.control(this.slot, this.epoll, how, fd, events | EpollBit.ET, fd, 0)
    })
    // Nobody would ever hear of one that found no room in there.
    if (errno < 0) throw new SocketError(-errno)
    this.look()
  }
  private hold(fd: number): Connection {
    const connection = new Connection(this, fd)
    this.open.set(fd, connection)
    return connection
  }
  /** From now on it hears its news. */
  private async heard(connection: Connection): Promise<Connection> {
    try {
      await this.watch(connection, Ctl.ADD, NEWS)
      return connection
    } catch (error) {
      await connection.close()
      throw error
    }
  }
  async close(connection: Connection): Promise<void> {
    const { fd } = connection
    if (this.open.get(fd) !== connection) return
    this.open.delete(fd)
    // The end of the process closes it too.
    await whenFree(this.kernel, this.patience, () => {
      if (!this.isStopped) this.kernel.close(this.slot, fd)
    })
    connection.tell()
    // Whoever waits for room in it would hear of that only at the next look.
    this.goOn()
  }
  /** Closes it, and the other side hears that it was reset. */
  async reset(connection: Connection): Promise<void> {
    const { sockets } = this
    await this.on(
      connection,
      (rust) => rust.resets(connection.fd),
      (file) => {
        sockets.setOption(file, Option.RESET, true)
        return 0
      },
    )
    await connection.close()
  }
  /** Its calls answer at once when it `isListener`, and otherwise those that send wait for room. */
  private async made(type: SocketType, domain: Domain, isListener: boolean): Promise<Connection> {
    const { rust, slot, sockets } = this
    const fd = await this.call(
      () =>
        rust?.open({ domain, type }, isListener) ??
        sockets.open(slot, domain, type, isListener, true),
    )
    if (fd < 0) throw new SocketError(-fd)
    return this.hold(fd)
  }
  /** One that others connect to or send to. */
  private async socket(type = SocketType.STREAM, domain = Domain.INET4): Promise<Connection> {
    return this.heard(await this.made(type, domain, true))
  }
  /** What is there to read, at most `most` bytes. Or 0 after the last ones, or a negative errno. */
  read(connection: Connection, most: number): Promise<Uint8Array<ArrayBuffer> | number> {
    const { sockets, slot } = this
    return this.on<Uint8Array<ArrayBuffer> | number>(
      connection,
      (rust) => rust.read(connection.fd, most),
      (file) => {
        const into = this.buffer.subarray(0, most)
        const count = sockets.read(slot, file, false, into, false)
        // In the same step, because the next read of any connection uses the same buffer.
        return count > 0 ? into.slice(0, count) : count
      },
    )
  }
  /** Until some of it has found room. */
  write(connection: Connection, bytes: Uint8Array): Promise<number> {
    const { sockets, slot } = this
    return this.wait(
      connection,
      (rust) => rust.write(connection.fd, bytes),
      (file) => sockets.write(slot, file, true, bytes),
    )
  }
  finish(connection: Connection): Promise<number> {
    return this.on(
      connection,
      (rust) => rust.shutdown(connection.fd, Shut.WRITE),
      (file) => this.sockets.shutdown(file, Shut.WRITE),
    )
  }
  /** What the kernel knows of it. */
  async factsOf(connection: Connection): Promise<SocketLook> {
    const facts = await this.on<SocketLook | number>(
      connection,
      (rust) => rust.look(connection.fd),
      (file) => this.factsHere(file),
    )
    if (typeof facts === "number") throw new SocketError(-facts)
    return facts
  }
  private factsHere(file: number): SocketLook {
    const { kernel, sockets } = this
    const socket = sockets.socketOf(file)
    const pid = sockets.get(socket, K.PeerPid)
    const slot = kernel.find(pid)
    const of = (field: P, otherwise: number): number =>
      slot === NONE ? otherwise : kernel.proc(slot, field)
    const to = sockets.get(socket, K.Out) - 1
    return {
      number: socket + 1,
      shut: sockets.get(socket, K.Shut),
      isGone: to < 0 || kernel.words[PIPE_BASE + to * I.WORDS + I.Readers] === 0,
      pid,
      uid: of(P.Uid, NOBODY),
      gid: of(P.Gid, NOBODY),
      image: sockets.get(socket, K.PeerImage),
      gateway: of(P.Gateway, 0),
      port: sockets.get(socket, K.Port),
      host: sockets.nameOf(socket).slice(),
    }
  }
  /** The next connection that a listener has. */
  async accept(listener: Connection): Promise<Connection> {
    const { sockets, slot } = this
    for (;;) {
      const fd = await this.on(
        listener,
        (rust) => rust.accept(listener.fd),
        (file) => sockets.accept(slot, file, false, false, true),
      )
      if (fd >= 0) return this.heard(this.hold(fd))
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
    return this.kept(listener, this.listens(listener, most))
  }
  private listens(listener: Connection, most: number): Promise<number> {
    return this.must(
      listener,
      (rust) => rust.listen(listener.fd, most),
      (file) => this.sockets.listen(file, most),
    )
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
    const listener = await this.socket(SocketType.STREAM, Domain.UNIX)
    const start = async (): Promise<void> => {
      const { number } = await this.factsOf(listener)
      const inode = await place(number)
      const address = { ...newAddress(), domain: Domain.UNIX, name, inode }
      await this.must(
        listener,
        (rust) => rust.bindToFile(listener.fd, name, inode),
        (file) => this.sockets.bind(file, address),
      )
      await this.listens(listener, most)
    }
    return this.kept(listener, start())
  }
  /** What programs in here send to this port without a connection. */
  datagrams(port: number): Promise<Connection> {
    return this.bound(SocketType.DGRAM, port)
  }
  private async bound(type: SocketType, port: number): Promise<Connection> {
    const socket = await this.socket(type)
    const binding = this.must(
      socket,
      (rust) => rust.bind(socket.fd, port),
      (file) => this.sockets.bind(file, { ...newAddress(), port }, false),
    )
    return this.kept(socket, binding)
  }
  /** The socket after this step. One that is no use is given back. */
  private async kept(socket: Connection, step: Promise<unknown>): Promise<Connection> {
    try {
      await step
      return socket
    } catch (error) {
      await socket.close()
      throw error
    }
  }
  /** The next message, with at most as many bytes as `into` has room for. */
  async receive(socket: Connection, into: Uint8Array): Promise<Datagram> {
    for (;;) {
      const came = await this.on<Arrived | number>(
        socket,
        (rust) => rust.receive(socket.fd, into.length),
        (file) => this.receiveHere(file, into),
      )
      if (typeof came !== "number") {
        const { domain, port, bytes, isWhole, gateway } = came
        return { domain, port, bytes, isWhole, way: this.ways.get(gateway)?.way }
      }
      if (came !== -Errno.AGAIN) throw new SocketError(-came)
      await socket.news()
    }
  }
  private receiveHere(file: number, into: Uint8Array): Arrived | number {
    const { kernel, sockets, slot } = this
    const from = newReceived()
    const count = sockets.receive(slot, file, false, into, false, from)
    if (count < 0) return count
    const { domain, port, pid, length } = from
    const whose = kernel.find(pid)
    const gateway = whose === NONE ? 0 : kernel.proc(whose, P.Gateway)
    return {
      domain,
      port,
      bytes: new Uint8Array(into.subarray(0, count)),
      isWhole: length === count,
      gateway,
    }
  }
  /** Whether the socket that sent a message is still there when `work` is over. The answer comes sooner when it is closed. */
  async outlasts({ port }: Sender, work: Promise<unknown>): Promise<boolean> {
    while (!(await endsWithin(work, LOOK_FOR_SENDER_MS))) {
      const isThere = await this.locked(() => this.sockets.atPort(port, SocketType.DGRAM) !== NONE)
      if (!isThere) return false
    }
    return true
  }
  /** Nobody hears of it when the message is lost. */
  async send(socket: Connection, bytes: Uint8Array, { domain, port }: Sender): Promise<void> {
    const to = { domain, port }
    await this.on(
      socket,
      (rust) => rust.send(socket.fd, bytes, to),
      (file) => this.sockets.send(this.slot, file, bytes, { ...newAddress(), ...to }),
    )
  }

  /** Whether a connection can reach it. Without the lock the answer is only true for the moment. */
  isListening(server: Server): boolean {
    if (!this.rust) return this.isFirst(server)
    return this.sockets.listeners().some(({ number }) => number === server.number)
  }
  /**
   * Two servers of different families can have one port. The core in TypeScript knows only the port, and connects to the first
   * server that has it.
   */
  private isFirst({ port, number }: Server): boolean {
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
    const { sockets, slot } = this
    const { family, port, number } = server
    const to = { domain: family === IpFamily.V6 ? Domain.INET6 : Domain.INET4, port }
    const connection = await this.made(SocketType.STREAM, to.domain, false)
    const start = async (): Promise<void> => {
      onSocket(connection)
      await this.wait(
        connection,
        (rust) => rust.dial(connection.fd, to, number),
        (file) =>
          this.isFirst(server)
            ? sockets.connect(slot, file, { ...newAddress(), ...to }, false)
            : -NetErrno.CONNREFUSED,
      )
    }
    // Only now it has the pipes that its news come from.
    return this.heard(await this.kept(connection, start()))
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
    const number = await this.must(
      listener,
      (rust) => rust.openGateway(listener.fd),
      (file) => this.sockets.openGateway(file),
    )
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
  /** The way of the program at the other end, if it has one and is still there. */
  async wayOfPeer(connection: Connection): Promise<NetworkEgress | undefined> {
    return this.ways.get((await this.factsOf(connection)).gateway)?.way
  }
  /** Who has connected. Of the process the kernel remembers only the number, so of one that has ended already nobody knows the user. */
  async peerOf(connection: Connection): Promise<Peer> {
    const { pid, uid, gid, image } = await this.factsOf(connection)
    return { pid, uid, gid, image }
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
    const { host, port } = await this.factsOf(inner)
    const target = { host: hostText(host), port }
    const names = this.names?.namesOf(way, target.host)
    let outer: NetOutboundStream | undefined
    let errno = way.connect ? 0 : NetErrno.NETUNREACH
    try {
      if (way.connect)
        outer = await opened(way.connect, names ? { ...target, names } : target, signal)
    } catch (error) {
      errno = netErrorErrno((error as { code?: string } | undefined)?.code)
    }
    const settled = await this.on(
      inner,
      (rust) => rust.settle(inner.fd, errno),
      (file) => this.sockets.settle(file, errno),
    )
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
/** Makes a call that takes the lock by itself, as soon as nobody else has that. Nothing when it took too long. */
function whenFree<T>(
  kernel: Kernel,
  patience: Patience,
  work: UnderLock<T>,
): Promise<{ readonly answer: T } | undefined> {
  return kernel.whenFree(() => ({ answer: work() }), undefined, patience())
}
/** For a caller who needs the answer. */
async function answered<T>(change: Promise<{ readonly answer: T } | undefined>): Promise<T> {
  const done = await change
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
