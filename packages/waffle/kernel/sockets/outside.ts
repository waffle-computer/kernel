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
import { Kernel, unlessTold } from "../core.ts"
import { Ready } from "../tables/process.ts"
import { Errno, P, PAGE_OWNER, PROC_BASE, WOULD_BLOCK } from "../tables/layout.ts"
import type { Settled, UnderLock } from "../tables/lock.ts"
import { Ctl, EpollBit } from "../tables/events.ts"
import { Domain, NetErrno, Shut, SocketType } from "../tables/sockets.ts"
import { ECANCELED, ENOTSUP } from "../../core/control/errno.ts"
import { memoizeLoad } from "../../core/control/memoize-load.ts"
import { IpFamily, IPV4_BYTES } from "../../browser/net/net-constants.ts"
import { unmapped } from "../../browser/net/own-address.ts"
import type { PageInRust, PageOwner } from "../core/page-in-rust.ts"
import type { SocketLook } from "../core/host-calls.ts"
import { type SocketRows, socketRows } from "./listening.ts"
import { Lookout } from "../events/lookout.ts"
import { letGo, MOST_STALL_MS, opened, relay } from "./far-side.ts"
import { SocketsInTypeScript } from "./in-typescript.ts"
import type { Message, PageMessages } from "./messages.ts"
import { MessagesInRust } from "./messages-in-rust.ts"
import { type Arrived, type Here, MOST_NEWS, type PageSockets, type Server } from "./tables.ts"

function comparison(kernel: PageOwner): Kernel {
  if (kernel instanceof Kernel) return kernel
  throw new Error("no TypeScript socket tables")
}

const CHUNK = 65536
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
  /**
   * Until some of it has found room. Answers how many bytes that were. The files have gone with the first of them, or none has when this
   * rejects. They are descriptors of the page's process for sockets, and have to stay open until then.
   */
  send(bytes: Uint8Array, files: readonly number[] = []): Promise<number> {
    if (files.length === 0) return this.outside.write(this, bytes)
    return this.outside.sendMessage(this, bytes, files)
  }
  /**
   * The next bytes with the files that come with them, at most so many of each, and `most` is at least 1. Whoever gets the files has to
   * close them. One call at a time, as with `read`: of two that wait only the later one hears of news, and the other never ends.
   */
  async receive(most: number, room: number): Promise<Message> {
    for (;;) {
      const came = await this.outside.receiveMessage(this, Math.min(most, CHUNK), room)
      if (typeof came !== "number") return came
      if (came !== -Errno.AGAIN) throw new SocketError(-came)
      await this.news()
    }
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
  /** The size of the original datagram before truncation. */
  readonly length: number
  /** Where a program's own connections leave, if it has a way out. */
  readonly way: NetworkEgress | undefined
  /** False when more was sent than there was room for. */
  readonly isWhole: boolean
}
export type Sender = Here

/** The process at the other end. Its user and group are those that it has now. `image` stays what it was. */
export type Peer = Pick<SocketLook, "pid" | "uid" | "gid" | "image">
/** One call for a connection that is open. */
type Call<T> = (calls: PageSockets, fd: number) => Settled<T>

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
  /** For a page whose system has its core in Rust. Then nothing here is made in TypeScript. */
  readonly core?: PageInRust | undefined
}

export class Outside {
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
    readonly kernel: PageOwner,
    /** For a look at the tables without their lock. */
    readonly sockets: SocketRows,
    private readonly calls: PageSockets,
    /** Open files beside the bytes. Only the core in Rust passes them. */
    private readonly messages: PageMessages | undefined,
    readonly slot: number,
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
    kernel: PageOwner,
    { load = loadNames, patience = endless, mostStall = MOST_STALL_MS, core }: OutsideOptions = {},
  ): Promise<Outside> {
    const sockets = socketRows(kernel.words)
    const make = core ? () => core.newProcess() : () => comparison(kernel).createHost(kernel.worker)
    const slot = await answered(whenFree(kernel, patience, make))
    if (slot < 0) throw new SocketError(-slot)
    const calls = core
      ? core.socketsOf(slot, sockets)
      : new SocketsInTypeScript(comparison(kernel), slot, new Uint8Array(CHUNK))
    try {
      const news = await answered(whenFree(kernel, patience, () => calls.openNews()))
      if (news < 0) throw new SocketError(-news)
    } catch (error) {
      await whenFree(kernel, patience, () => kernel.end(slot, 0))
      throw error
    }
    const messages = core && new MessagesInRust(core, slot)
    return new Outside(kernel, sockets, calls, messages, slot, load, patience, mostStall)
  }
  /** Every connection that it holds is lost. */
  async stop(): Promise<void> {
    if (this.isStopped) return
    this.isStopped = true
    for (const each of this.underWay) each.abort()
    this.lookout.stop()
    const all = Array.from(this.open.values())
    this.open.clear()
    try {
      // When somebody keeps the lock, the system ends without this too.
      await whenFree(this.kernel, this.patience, () => this.kernel.end(this.slot, 0))
    } finally {
      for (const connection of all) connection.tell()
      this.goOn()
    }
  }

  // The tables. The page may not sleep, so it waits for the lock in its own way.

  /** Makes a call as soon as nobody else has the lock. */
  private async call<T>(work: UnderLock<T>): Promise<T> {
    const { calls, kernel, patience } = this
    const whole = (): { readonly answer: Settled<T> } => {
      if (this.isStopped) throw new SocketError(Errno.BADF)
      return { answer: work() }
    }
    const isPointless = patience()
    const change = calls.takesLock
      ? kernel.whenFree(whole, undefined, isPointless)
      : comparison(kernel).whenTaken(whole, undefined, isPointless)
    return (await answered(change)) as T
  }
  /** The same for a connection, as long as it is open. */
  private on<T>(connection: Connection, work: Call<T>): Promise<T> {
    return this.call(() => {
      this.mustBeOpen(connection)
      return work(this.calls, connection.fd)
    })
  }
  /** Its descriptor may belong to another one later. So whoever uses that asks in the same step. */
  mustBeOpen(connection: Connection): void {
    if (this.open.get(connection.fd) !== connection) throw new SocketError(Errno.BADF)
  }
  /** The same for a call that answers an errno, which is thrown. */
  async must(connection: Connection, work: Call<number>): Promise<number> {
    const result = await this.on(connection, work)
    if (result < 0) throw new SocketError(-result)
    return result
  }
  /** The same for one that may have to wait. */
  private async wait(connection: Connection, work: Call<number>): Promise<number> {
    const { words } = this.kernel
    for (;;) {
      // Whatever wakes the process after this look may be what the call waits for.
      const seen = Atomics.load(words, this.wakeAt)
      const result = await this.on(connection, work)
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
    const again = this.kernel.mutex.again(() => {
      // Before the work, which may throw.
      this.isAsking = false
      if (this.handOut()) return true
      this.isAsking = true
      return undefined
    })
    again.catch(unlessTold)
  }
  /** Hands out what has happened. False when somebody else has the lock. */
  private handOut(): boolean {
    this.goOn()
    if (this.isStopped) return true
    const told: number[] = []
    const count = this.calls.news((fd) => told.push(fd))
    for (const fd of told) this.open.get(fd)?.tell()
    if (told.length > 0) this.lookout.sooner()
    if (count === undefined) return false
    if (count >= MOST_NEWS) queueMicrotask(() => this.look())
    return true
  }

  // Connections

  async watch(connection: Connection, how: Ctl, events: number): Promise<void> {
    // Nobody would ever hear of one that found no room in there.
    await this.must(connection, (calls, fd) => calls.watch(fd, how, events | EpollBit.ET))
    this.look()
  }
  private hold(fd: number): Connection {
    const connection = new Connection(this, fd)
    this.open.set(fd, connection)
    return connection
  }
  /** From now on it hears its news. */
  private heard(connection: Connection): Promise<Connection> {
    return this.kept(connection, this.watch(connection, Ctl.ADD, NEWS))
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
    await this.on(connection, (calls, fd) => calls.resets(fd))
    await connection.close()
  }
  /** Its calls answer at once when it `isListener`, and otherwise those that send wait for room. */
  private async made(type: SocketType, domain: Domain, isListener: boolean): Promise<Connection> {
    const fd = await this.call(() => this.calls.open({ domain, type }, isListener))
    if (fd < 0) throw new SocketError(-fd)
    return this.hold(fd)
  }
  /** One that others connect to or send to. */
  private async socket(type = SocketType.STREAM, domain = Domain.INET4): Promise<Connection> {
    return this.heard(await this.made(type, domain, true))
  }
  /** What is there to read, at most `most` bytes. Or 0 after the last ones, or a negative errno. */
  read(connection: Connection, most: number): Promise<Uint8Array<ArrayBuffer> | number> {
    return this.on<Uint8Array<ArrayBuffer> | number>(connection, (calls, fd) =>
      calls.read(fd, most),
    )
  }
  /** Until some of it has found room. */
  write(connection: Connection, bytes: Uint8Array): Promise<number> {
    return this.wait(connection, (calls, fd) => calls.write(fd, bytes))
  }
  /** The same with files. */
  sendMessage(
    connection: Connection,
    bytes: Uint8Array,
    files: readonly number[],
  ): Promise<number> {
    return this.wait(connection, (_calls, fd) => this.messages?.send(fd, bytes, files) ?? -ENOTSUP)
  }
  /** What is there, as `read`, with its files. */
  receiveMessage(connection: Connection, most: number, room: number): Promise<Message | number> {
    return this.on<Message | number>(
      connection,
      (calls, fd) => this.messages?.receive(fd, most, room) ?? onlyBytes(calls, fd, most),
    )
  }
  /** Closes files that came in a message. After `stop` they are closed already, and another process may have their numbers. */
  async closeFiles(files: readonly number[]): Promise<void> {
    const { kernel, patience, slot } = this
    for (const fd of files)
      // One at a time: whatever finds the lock taken is made again, and a number that is free may belong to the next file.
      await whenFree(kernel, patience, () => {
        if (!this.isStopped) kernel.close(slot, fd)
      })
  }
  finish(connection: Connection): Promise<number> {
    return this.on(connection, (calls, fd) => calls.shutdown(fd, Shut.WRITE))
  }
  /** What the kernel knows of it. */
  async factsOf(connection: Connection): Promise<SocketLook> {
    const facts = await this.on<SocketLook | number>(connection, (calls, fd) => calls.look(fd))
    if (typeof facts === "number") throw new SocketError(-facts)
    return facts
  }
  /** The next connection that a listener has. */
  async accept(listener: Connection): Promise<Connection> {
    for (;;) {
      const fd = await this.on(listener, (calls, own) => calls.accept(own))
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
    return this.must(listener, (calls, fd) => calls.listen(fd, most))
  }
  /**
   * The same behind the name of a file, which `give` makes and gives to the socket. Whoever finds the file before this one listens
   * is refused, as on Linux between `bind` and `listen`.
   */
  async listenAt(
    most: number,
    give: (listener: Connection) => Promise<unknown>,
  ): Promise<Connection> {
    const listener = await this.socket(SocketType.STREAM, Domain.UNIX)
    const start = async (): Promise<void> => {
      await give(listener)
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
    const binding = this.must(socket, (calls, fd) => calls.bind(fd, port))
    return this.kept(socket, binding)
  }
  /** The socket after this step. One that is no use is given back, and whoever asked hears why it is none. */
  private async kept(socket: Connection, step: Promise<unknown>): Promise<Connection> {
    try {
      await step
      return socket
    } catch (error) {
      await socket.close().catch(ignore)
      throw error
    }
  }
  /** The next message, with at most so many bytes. */
  async receive(socket: Connection, most: number): Promise<Datagram> {
    for (;;) {
      const came = await this.on<Arrived | number>(socket, (calls, fd) => calls.receive(fd, most))
      if (typeof came !== "number") {
        const { domain, port, bytes, length, gateway } = came
        const isWhole = length === bytes.length
        return { domain, port, bytes, length, isWhole, way: this.ways.get(gateway)?.way }
      }
      if (came !== -Errno.AGAIN) throw new SocketError(-came)
      await socket.news()
    }
  }
  /** Whether the socket that sent a message is still there when `work` is over. The answer comes sooner when it is closed. */
  async outlasts({ port }: Sender, work: Promise<unknown>): Promise<boolean> {
    while (!(await endsWithin(work, LOOK_FOR_SENDER_MS))) {
      if (!(await this.call(() => this.calls.isSending(port)))) return false
    }
    return true
  }
  /** A local send error is reported even though delivery is never guaranteed. */
  async send(socket: Connection, bytes: Uint8Array, { domain, port }: Sender): Promise<void> {
    await this.must(socket, (calls, fd) => calls.send(fd, bytes, { domain, port }))
  }

  /** Whether a connection can reach it. Without the lock the answer is only true for the moment. */
  isListening(server: Server): boolean {
    return this.calls.isListening(server)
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
    const { family, port } = server
    const to = { domain: family === IpFamily.V6 ? Domain.INET6 : Domain.INET4, port }
    const connection = await this.made(SocketType.STREAM, to.domain, false)
    const start = async (): Promise<void> => {
      onSocket(connection)
      await this.wait(connection, (calls, fd) => calls.dial(fd, to, server))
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
    const opening = this.must(listener, (calls, fd) => calls.openGateway(fd))
    await this.kept(listener, opening)
    const number = await opening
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
  /**
   * Who has connected. With the core in Rust these are the user and the group from the `connect`, also when that process has ended. The
   * core in TypeScript remembers only the number of the process, and looks for the rest now. When nobody is known, both are 65534.
   */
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
    const settled = await this.on(inner, (calls, fd) => calls.settle(fd, errno))
    if (settled === 0) return outer
    // The program has closed it meanwhile.
    if (outer) letGo(outer)
    return undefined
  }
}

/** What `read` says, as a message. */
function onlyBytes(calls: PageSockets, fd: number, most: number): Message | number {
  if (most < 1) return -Errno.INVAL
  const came = calls.read(fd, most)
  if (typeof came === "number" && came !== 0) return came
  return { bytes: came === 0 ? new Uint8Array(0) : came, files: [], isTruncated: false }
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
  kernel: PageOwner,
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
