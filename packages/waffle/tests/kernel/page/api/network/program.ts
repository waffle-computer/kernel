/** A program's end of a socket, on the same tables as the page. This thread plays it, so a test decides when it does something. */
import { addedTo } from "../../../../../kernel/core-install.ts"
import { toStore } from "../../../../../kernel/page/own/files/paths.ts"
import {
  Domain,
  Kernel,
  newAddress,
  newStat,
  P,
  ROOT_INO,
  Shut,
  SocketType,
  type Sockets,
} from "../../../core.ts"
import type { FileRuntime } from "../files/file-runtime.ts"

/** The page's own numbers are above those of all Workers. */
const WORKER = 0

export class Program {
  private readonly kernel: Kernel
  private readonly sockets: Sockets
  readonly slot: number

  constructor(private readonly all: FileRuntime) {
    this.kernel = new Kernel(all.memory, all.at, WORKER)
    this.sockets = addedTo(this.kernel).sockets
    this.slot = this.kernel.createHost(WORKER)
  }
  get pid(): number {
    return this.kernel.proc(this.slot, P.Pid)
  }
  runAs(uid: number, gid: number): void {
    this.kernel.setProc(this.slot, P.Uid, uid)
    this.kernel.setProc(this.slot, P.Gid, gid)
  }
  /** As if it called `exec`. */
  exec(): void {
    this.kernel.prepareExec(this.slot)
  }
  /** A stream that is connected to the socket with this path, or an errno below zero. It never waits. */
  connect(path: string): Stream | number {
    const { files } = this.all
    const stat = newStat()
    files.actFor(0, 0)
    const missing = files.stat(ROOT_INO, toStore(path), true, stat)
    if (missing < 0) return missing
    const address = {
      ...newAddress(),
      domain: Domain.UNIX,
      name: new TextEncoder().encode(path),
      inode: files.identityOf(stat.row),
      named: stat.aux,
    }
    const { kernel, sockets, slot } = this
    const fd = sockets.open(slot, Domain.UNIX, SocketType.STREAM, true, true)
    if (fd < 0) return fd
    const errno = sockets.connect(slot, kernel.file(slot, fd), address, true)
    if (errno === 0) return new Stream(kernel, sockets, slot, fd)
    kernel.close(slot, fd)
    return errno
  }
  /** The same for one that must succeed. */
  connected(path: string): Stream {
    const stream = this.connect(path)
    if (typeof stream === "number") throw new Error(`connect: errno ${-stream}`)
    return stream
  }
  end(): void {
    this.kernel.end(this.slot, 0)
  }
}
/** Its calls answer at once: a count, or an errno below zero. */
class Stream {
  constructor(
    private readonly kernel: Kernel,
    private readonly sockets: Sockets,
    private readonly slot: number,
    private readonly fd: number,
  ) {}
  private get file(): number {
    return this.kernel.file(this.slot, this.fd)
  }
  write(bytes: Uint8Array): number {
    return this.sockets.write(this.slot, this.file, false, bytes)
  }
  read(most = 65_536): Uint8Array | number {
    const into = new Uint8Array(most)
    const count = this.sockets.read(this.slot, this.file, false, into, false)
    return count < 0 ? count : into.subarray(0, count)
  }
  /** Its last byte is sent. */
  finish(): void {
    this.sockets.shutdown(this.file, Shut.WRITE)
  }
  close(): void {
    this.kernel.close(this.slot, this.fd)
  }
}
export type { Stream }
