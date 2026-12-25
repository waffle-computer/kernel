/** A page and a Worker on the same tables, without programs. The test says what a server there does, one call at a time. */
import { addedTo } from "../../../kernel/core-install.ts"
import type { PageInRust } from "../../../kernel/core/page-in-rust.ts"
import { listeningIn } from "../../../kernel/sockets/listening.ts"
import { Outside, type Server as Listener } from "../../../kernel/sockets/outside.ts"
import { memoryFor, pageCore } from "../page/api/memory.ts"
import {
  Domain,
  Errno,
  Kernel,
  kernelLayout,
  newAddress,
  P,
  PAGE_OWNER,
  SharedStore,
  SocketType,
} from "../core.ts"

const LOOKS = 2000
const LOOK_MS = 5
const BACKLOG = 8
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
    readonly worker: Kernel,
    readonly outside: Outside,
    /** The way to the core in Rust. Without it the page asks the one in TypeScript. */
    readonly core: PageInRust | undefined,
  ) {}
  static async open(): Promise<Place> {
    const { memory, core: modules } = memoryFor(at)
    SharedStore.format(memory, at, false)
    const page = new Kernel(memory, at, PAGE_OWNER)
    // As `System` has it.
    page.mutex.mayPark = false
    const core = pageCore(page, modules)
    const outside = await Outside.start(page, { core })
    return new Place(page, new Kernel(memory, at, 0), outside, core)
  }
  /** A process that counts as a program's. */
  process(parent?: Process): Process {
    const slot = this.worker.createHost(0)
    this.worker.setProc(slot, P.IsPage, 0)
    if (parent) this.worker.setProc(slot, P.Parent, parent.slot)
    return new Process(this.worker, slot)
  }
}

export class Process {
  constructor(
    readonly kernel: Kernel,
    readonly slot: number,
  ) {}
  get pid(): number {
    return this.kernel.proc(this.slot, P.Pid)
  }
  listen(port: number): Server {
    const { sockets } = addedTo(this.kernel)
    const fd = sockets.open(this.slot, Domain.INET4, SocketType.STREAM, true, true)
    const file = this.kernel.file(this.slot, fd)
    if (sockets.bind(file, { ...newAddress(), port }) < 0) throw new Error("no such port")
    sockets.listen(file, BACKLOG)
    return new Server(this, fd)
  }
  /** Gets a descriptor of the same open file, as a child does that was forked. */
  share({ file }: Server): void {
    this.kernel.update(() => this.kernel.bind(this.slot, 0, file, 0))
  }
  end(): void {
    this.kernel.end(this.slot, 0)
  }
}

export class Server {
  readonly file: number
  readonly listener: Listener
  constructor(
    private readonly process: Process,
    private readonly fd: number,
  ) {
    const { kernel, slot } = process
    this.file = kernel.file(slot, fd)
    const { sockets } = addedTo(kernel)
    // The newest one.
    this.listener = listeningIn(sockets).at(-1)!
  }
  /** The next connection, once there is one. */
  async accept(): Promise<Peer> {
    const { kernel, slot } = this.process
    const { sockets } = addedTo(kernel)
    let fd = -1
    await until(
      () => (fd = sockets.accept(slot, this.file, false, true, true)) >= 0,
      "a connection",
    )
    return new Peer(this.process, fd)
  }
  /** Whether somebody has connected whom nobody has accepted yet. */
  hasNobody(): boolean {
    const { kernel, slot } = this.process
    return addedTo(kernel).sockets.accept(slot, this.file, false, true, true) === -Errno.AGAIN
  }
  close(): void {
    this.process.kernel.close(this.process.slot, this.fd)
  }
}

/** The server's side of a connection. */
export class Peer {
  readonly file: number
  constructor(
    private readonly process: Process,
    private readonly fd: number,
  ) {
    this.file = process.kernel.file(process.slot, fd)
  }
  /** How many bytes found room, or -errno. */
  send(bytes: Uint8Array): number {
    const { kernel, slot } = this.process
    return addedTo(kernel).sockets.write(slot, this.file, false, bytes)
  }
  /** What is there now: the bytes, or 0 for the end, or -errno. */
  look(): Uint8Array | number {
    const into = new Uint8Array(1 << 16)
    const { kernel, slot } = this.process
    const count = addedTo(kernel).sockets.read(slot, this.file, false, into, false)
    return count > 0 ? into.subarray(0, count) : count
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
  close(): void {
    this.process.kernel.close(this.process.slot, this.fd)
  }
}
