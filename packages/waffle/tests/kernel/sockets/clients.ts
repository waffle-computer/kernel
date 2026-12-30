/** A page, and programs beside it that use its network with the calls of their libc. One thread plays all of them. */
import { setProcessWord } from "../processes.ts"
import { inet } from "../core/socket-steps.ts"
import { Ctl } from "../../../kernel/tables/events.ts"
import { Domain, NetErrno, SocketType } from "../../../kernel/tables/sockets.ts"
import { Durable } from "../../../kernel/tables/store.ts"
import { Errno, P, PAGE_OWNER } from "../../../kernel/tables/layout.ts"
import { formatFiles, Kernel } from "../core.ts"
import type { KernelLayout } from "../../../kernel/tables/memory.ts"
import { Ready } from "../../../kernel/tables/process.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { memoryFor, pageCore } from "../page/api/memory.ts"
import { Beside } from "../page/beside.ts"
import { ProgramCalls } from "../page/program-calls.ts"
import { type Datagram, Sockets } from "../page/sockets.ts"

const MOST_BYTES = 65_536
const MOST_EVENTS = 8
/** Of `struct epoll_event`: the bits, and after a gap the number of whoever asked for them. */
const EVENT_WORDS = 4
const isUnderWay: ReadonlySet<number> = new Set([-NetErrno.INPROGRESS, -NetErrno.ALREADY])
/** An address on this computer, as programs of IPv4 have it. */
export const here = (port: number): Uint8Array => inet(port)
export const everywhere = (port: number): Uint8Array => inet(port, [0, 0, 0, 0])

/** Tables with nobody but the page, and whoever comes beside it. */
export function newPage(at: KernelLayout) {
  const { memory, core: modules } = memoryFor(at)
  formatFiles(memory, at, Durable.NO)
  const page = new Kernel(memory, at, PAGE_OWNER)
  // As `System` has it.
  page.mutex.mayPark = false
  /** How whoever has these tables reaches the core in Rust. */
  const coreOf = (kernel: Kernel) => pageCore(kernel, modules)
  return { page, beside: new Beside(memory, at), core: coreOf(page), coreOf }
}

/** A program whose connections leave through one way of the page, or through none. */
export class Client {
  readonly calls: ProgramCalls
  readonly sockets: Sockets
  constructor(
    readonly beside: Beside,
    gateway = 0,
    readonly task: Task = beside.newProcess(),
  ) {
    const { world } = beside
    setProcessWord(world.kernel, task.slot, P.Gateway, gateway)
    this.calls = new ProgramCalls(world, task)
    this.sockets = new Sockets(world, task)
  }
  get slot(): number {
    return this.task.slot
  }
  open(domain = Domain.INET4, type = SocketType.STREAM): Line {
    const fd = this.sockets.open(domain, type)
    if (fd < 0) throw new Error(`no socket: ${fd}`)
    return new Line(this, fd)
  }
  end(): void {
    this.beside.world.processes.end(this.slot, 0)
  }
}

/** One socket of a program. Each call answers at once: 0 or a count, or an errno below zero. */
export class Line {
  constructor(
    private readonly client: Client,
    readonly fd: number,
  ) {}
  private get sockets(): Sockets {
    return this.client.sockets
  }
  bind(address: Uint8Array): number {
    return this.sockets.bind(this.fd, address)
  }
  /** Shares its address with others that do so too, as servers do. */
  reuse(): number {
    return this.sockets.reuse(this.fd)
  }
  listen(backlog: number): number {
    return this.sockets.listen(this.fd, backlog)
  }
  /** The next connection, when there is one. */
  accept(): Line | undefined {
    const fd = this.sockets.accept(this.fd)
    if (fd === -Errno.AGAIN) return undefined
    if (fd < 0) throw new Error(`no connection: ${fd}`)
    return new Line(this.client, fd)
  }
  connect(address: Uint8Array): number {
    return this.sockets.connect(this.fd, address)
  }
  /** Connects, however long that takes. */
  async connected(address: Uint8Array): Promise<void> {
    while (isUnderWay.has(this.connect(address))) await Bun.sleep(1)
  }
  write(bytes: Uint8Array): number {
    return this.sockets.send(this.fd, bytes)
  }
  read(most = MOST_BYTES): Uint8Array | number {
    return this.sockets.receive(this.fd, most)
  }
  /** The next bytes, however long that takes. None at the end. */
  async heard(): Promise<Uint8Array> {
    for (;;) {
      const got = this.read()
      if (typeof got !== "number") return got
      if (got !== -Errno.AGAIN) throw new Error(`nothing comes any more: ${got}`)
      await Bun.sleep(1)
    }
  }
  /** Sends one datagram. */
  sendTo(bytes: Uint8Array, address: Uint8Array): number {
    return this.sockets.sendTo(this.fd, bytes, address)
  }
  /** Takes one, with the address of its sender. */
  receiveFrom(): Datagram | number {
    return this.sockets.receiveFrom(this.fd)
  }
  /** How many bytes were there, for a test that doesn't look at them. */
  take(most = MOST_BYTES): number {
    const got = this.read(most)
    return typeof got === "number" ? got : got.length
  }
  /** Says that no more bytes come. */
  finish(): number {
    return this.sockets.finish(this.fd)
  }
  close(): number {
    const { beside, task } = this.client
    return beside.world.by.close(task, this.fd)
  }
  /** Closes it so that the other end hears of a reset. */
  reset(): number {
    return this.sockets.resetAtEnd(this.fd) || this.close()
  }
  takeError(): number {
    return this.sockets.takeError(this.fd)
  }
  /** Looks for these events with an `epoll` of its own. What isn't asked for is told too: errors, and the end of both sides. */
  watch(wanted: number): Watch {
    return new Watch(this.client.calls, this.fd, wanted)
  }
}

class Watch {
  private readonly epoll: number
  constructor(
    private readonly calls: ProgramCalls,
    fd: number,
    wanted: number,
  ) {
    this.epoll = calls.call("epoll_create1", 0)
    const event = new Uint8Array(Int32Array.of(wanted, 0, fd, 0).buffer)
    const errno =
      this.epoll < 0 ? this.epoll : calls.call("epoll_ctl", this.epoll, Ctl.ADD, fd, event)
    if (errno < 0) throw new Error(`nobody can wait for ${fd}: ${errno}`)
  }
  /** What there is to tell now. */
  look(): readonly number[] {
    const { calls } = this
    const errno = calls.call("epoll_pwait", this.epoll, MOST_EVENTS, 0n, null)
    if (errno < 0) throw new Error(`epoll_pwait: ${errno}`)
    const words = new Int32Array(
      calls.result(calls.word(1) * EVENT_WORDS * Int32Array.BYTES_PER_ELEMENT).buffer,
    )
    return Array.from({ length: words.length / EVENT_WORDS }, (_, at) => words[at * EVENT_WORDS]!)
  }
}
/** All of it at once, as `poll` says it. */
export const READ_AND_WRITE: number = Ready.In | Ready.Out
