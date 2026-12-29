/** A page and a Worker on the same tables, without programs. The test says what a server there does, one call at a time. */
import { addedTo } from "../../../kernel/core-install.ts"
import { endProcess } from "../processes.ts"
import { WaitId, WaitOption } from "../../../kernel/abi/wire.ts"
import type { PageInRust } from "../../../kernel/core/page-in-rust.ts"
import { listeningIn } from "../../../kernel/sockets/listening.ts"
import { Outside } from "../../../kernel/sockets/outside.ts"
import type { Server as Listener } from "../../../kernel/sockets/tables.ts"
import { inet } from "../core/socket-steps.ts"
import type { Beside } from "../page/beside.ts"
import { Sockets } from "../page/sockets.ts"
import { Domain, Errno, type Kernel, kernelLayout, P } from "../core.ts"
import { newPage } from "../sockets/clients.ts"

const LOOKS = 2000
const LOOK_MS = 5
const BACKLOG = 8
const MOST_BYTES = 1 << 16
const at = kernelLayout({ pages: 64 })
const encoder = new TextEncoder()
const decoder = new TextDecoder()

export const bytesOf = (text: string): Uint8Array<ArrayBuffer> => encoder.encode(text)
export const textOf = (bytes: Uint8Array): string => decoder.decode(bytes)

export async function until(isSo: () => boolean, what = isSo.toString()): Promise<void> {
  for (let look = 0; !isSo(); look++) {
    if (look === LOOKS) throw new Error(`never: ${what}`)
    await Bun.sleep(LOOK_MS)
  }
}

export class Place {
  private constructor(
    readonly page: Kernel,
    readonly beside: Beside,
    readonly outside: Outside,
    /** The way to the core in Rust. Without it the page asks the one in TypeScript. */
    readonly core: PageInRust | undefined,
  ) {}
  static async open(): Promise<Place> {
    const { page, beside, core } = newPage(at)
    return new Place(page, beside, await Outside.start(page, { core }), core)
  }
  /** The tables as the programs' Worker sees them. */
  get worker(): Kernel {
    return this.beside.world.kernel
  }
  /** A process that counts as a program's. */
  process(parent?: Process): Process {
    const process = new Process(this.beside)
    if (parent) this.worker.setProc(process.slot, P.Parent, parent.slot)
    return process
  }
}

export class Process {
  readonly sockets: Sockets
  constructor(
    private readonly beside: Beside,
    readonly task = beside.newProcess(),
  ) {
    this.sockets = new Sockets(beside.world, task)
  }
  get kernel(): Kernel {
    return this.beside.world.kernel
  }
  get slot(): number {
    return this.task.slot
  }
  get pid(): number {
    return this.task.pid
  }
  listen(port: number): Server {
    const { sockets } = this
    const fd = sockets.open(Domain.INET4)
    sockets.reuse(fd)
    if (sockets.bind(fd, inet(port)) < 0) throw new Error("no such port")
    sockets.listen(fd, BACKLOG)
    return new Server(this, fd)
  }
  /** A child, which has the same open files. */
  fork(): Process {
    return new Process(this.beside, this.beside.fork(this.task))
  }
  close(fd: number): void {
    this.beside.world.by.close(this.task, fd)
  }
  end(): void {
    endProcess(this.kernel, this.slot, 0)
  }
  reap(child: Process): number {
    return this.beside.world.by.call(this.task, "waitid", WaitId.PID, child.pid, WaitOption.EXITED)
  }
}

export class Server {
  readonly listener: Listener
  constructor(
    private readonly process: Process,
    private readonly fd: number,
  ) {
    // The newest one.
    this.listener = listeningIn(addedTo(process.kernel).sockets).at(-1)!
  }
  /** The next connection, once there is one. */
  async accept(): Promise<Peer> {
    const { sockets } = this.process
    let fd = -1
    await until(() => (fd = sockets.accept(this.fd)) >= 0, "a connection")
    return new Peer(this.process, fd)
  }
  /** Whether somebody has connected whom nobody has accepted yet. */
  hasNobody(): boolean {
    return this.process.sockets.accept(this.fd) === -Errno.AGAIN
  }
  close(): void {
    this.process.close(this.fd)
  }
}

/** The server's side of a connection. */
export class Peer {
  constructor(
    private readonly process: Process,
    private readonly fd: number,
  ) {}
  /** How many bytes found room, or -errno. */
  send(bytes: Uint8Array): number {
    return this.process.sockets.send(this.fd, bytes)
  }
  /** What is there now: the bytes, or 0 for the end, or -errno. */
  look(): Uint8Array | number {
    const got = this.process.sockets.receive(this.fd, MOST_BYTES)
    return typeof got === "number" || got.length > 0 ? got : 0
  }
  /** All bytes up to the end, and how it ended: 0 or -errno. */
  async rest(): Promise<{ readonly bytes: Uint8Array; readonly end: number }> {
    const parts: Uint8Array[] = []
    for (;;) {
      let next: Uint8Array | number = -Errno.AGAIN
      await until(() => (next = this.look()) !== -Errno.AGAIN, "more bytes, or the end")
      if (typeof next === "number") return { bytes: Buffer.concat(parts), end: next }
      parts.push(next)
    }
  }
  /** So much of what comes, and not more. */
  async start(text: string): Promise<void> {
    let seen = ""
    await until(() => {
      const next = this.look()
      if (typeof next !== "number") seen += textOf(next)
      return seen.includes(text)
    }, text)
  }
  /** Its last byte is sent. */
  finish(): void {
    this.process.sockets.finish(this.fd)
  }
  close(): void {
    this.process.close(this.fd)
  }
}
