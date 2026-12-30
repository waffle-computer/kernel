/** A page and a Worker on the same tables, without programs. The test says what a server there does, one call at a time. */
import { setProcessWord } from "../processes.ts"
import type { Scheduler } from "../../../kernel/core/host/scheduler.ts"
import { type Listening, listeningIn, socketRows } from "../../../kernel/sockets/listening.ts"
import { Outside } from "../../../kernel/sockets/outside.ts"
import { socketWord } from "../audit/sockets.ts"
import { inet } from "../core/socket-steps.ts"
import type { Beside } from "../page/beside.ts"
import { Sockets } from "../page/sockets.ts"
import { Domain } from "../../../kernel/tables/sockets.ts"
import type { PipePair } from "../../../kernel/core/host-calls.ts"
import { Errno, P, ProcState } from "../../../kernel/tables/layout.ts"
import { Socket } from "../../../kernel/tables/rows.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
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

type Tables = ReturnType<typeof newPage>

export class Place {
  private constructor(
    readonly page: Tables["page"],
    readonly beside: Beside,
    readonly outside: Outside,
    /** The way to the core in Rust. Without it the page asks the one in TypeScript. */
    readonly core: Tables["core"],
  ) {}
  static async open(): Promise<Place> {
    const { page, beside, core } = newPage(at)
    return new Place(page, beside, await Outside.start(page, { core }), core)
  }
  /** The tables as the programs' Worker sees them. */
  get worker(): Scheduler {
    return this.beside.world.kernel
  }
  /** A process that counts as a program's. */
  process(parent?: Process): Process {
    const process = new Process(this.beside)
    if (parent) setProcessWord(this.worker, process.slot, P.Parent, parent.slot)
    return process
  }
}

export class Process {
  readonly sockets: Sockets
  constructor(
    private readonly beside: Beside,
    private readonly task = beside.newProcess(),
  ) {
    this.sockets = new Sockets(beside.world, task)
  }
  get kernel(): Scheduler {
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
    if (fd < 0) throw new Error(`no socket: ${fd}`)
    const errno = sockets.reuse(fd) || sockets.bind(fd, inet(port)) || sockets.listen(fd, BACKLOG)
    if (errno !== 0) throw new Error(`no server at port ${port}: ${errno}`)
    return new Server(this, fd, port)
  }
  /** A child, which has the same open files. */
  fork(): Process {
    return new Process(this.beside, this.beside.fork(this.task))
  }
  /** Takes the exit status of this child, which has ended. Its row is free then. */
  collect(child: Process): number {
    return this.beside.world.processes.collect(this.slot, child.pid)
  }
  pipe(): PipePair {
    return this.beside.world.processes.pipe(this.slot)
  }
  close(fd: number): void {
    const errno = this.beside.world.by.close(this.task, fd)
    if (errno !== 0) throw new Error(`could not close descriptor ${fd}: ${errno}`)
  }
  end(): void {
    const { kernel, slot, pid } = this
    this.beside.world.processes.end(slot, 0)
    if (kernel.proc(slot, P.Pid) === pid && kernel.proc(slot, P.State) === ProcState.Running)
      throw new Error(`process ${pid} did not end`)
  }
}

export class Server {
  readonly listener: Listening
  constructor(
    private readonly process: Process,
    readonly fd: number,
    port: number,
  ) {
    const { kernel, slot } = process
    const own = socketWord(kernel, slot, fd, Socket.Inode)
    const listener = listeningIn(socketRows(kernel.words)).find(({ number }) => number === own)
    if (listener?.port !== port) throw new Error(`descriptor ${fd} doesn't listen at port ${port}`)
    this.listener = listener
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
