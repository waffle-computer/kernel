/** A program's end of a socket, on the same tables as the page. This thread plays it, so a test decides when it does something. */
import { endProcess, setProcessWord } from "../../../processes.ts"
import { unix } from "../../../core/socket-steps.ts"
import { Domain } from "../../../../../kernel/tables/sockets.ts"
import { P, ProcState } from "../../../../../kernel/tables/layout.ts"
import type { Task } from "../../../../../kernel/worker/task/task.ts"
import { Callers } from "../../../callers.ts"
import type { Beside, Someone } from "../../beside.ts"
import { Sockets, type WithFiles } from "../../sockets.ts"
import type { FileRuntime } from "../files/file-runtime.ts"

const MOST_BYTES = 65_536
/** So much finds room beside the other arguments of the call. */
const MOST_WITH_FILES = 4096

export class Program {
  private readonly beside: Beside
  private readonly task: Task
  private readonly sockets: Sockets

  constructor({ beside }: Pick<FileRuntime, "beside">) {
    this.beside = beside
    this.task = beside.newProcess()
    this.sockets = new Sockets(beside.world, this.task)
  }
  get pid(): number {
    return this.task.pid
  }
  /** Its calls for files. */
  get files(): Someone {
    return this.beside.programIn(this.task.slot)
  }
  /** The end to read from and the one to write to. */
  pipe(): readonly [number, number] {
    return new Callers(this.beside.world).pipe(this.task)
  }
  runAs(uid: number, gid: number): void {
    const { kernel } = this.beside.world
    setProcessWord(kernel, this.task.slot, P.Uid, uid)
    setProcessWord(kernel, this.task.slot, P.Gid, gid)
  }
  /** As if it called `exec`. */
  exec(): void {
    this.beside.world.programs.prepareExec(this.task.slot)
  }
  /** A stream that is connected to the socket with this path, or an errno below zero. It never waits. */
  connect(path: string): Stream | number {
    const { sockets } = this
    const fd = sockets.open(Domain.UNIX)
    if (fd < 0) return fd
    const close = (): number => this.beside.world.by.close(this.task, fd)
    const errno = sockets.connect(fd, unix(path))
    if (errno === 0) return new Stream(sockets, fd, close)
    close()
    return errno
  }
  /** The same for one that must succeed. */
  connected(path: string): Stream {
    const stream = this.connect(path)
    if (typeof stream === "number") throw new Error(`connect: errno ${-stream}`)
    return stream
  }
  end(): void {
    const { kernel } = this.beside.world
    endProcess(kernel, this.task.slot, 0)
    if (kernel.proc(this.task.slot, P.State) === ProcState.Running)
      throw new Error("the socket's process is still running")
  }
}
/** Its calls answer at once: a count, or an errno below zero. */
class Stream {
  constructor(
    private readonly sockets: Sockets,
    private readonly fd: number,
    readonly close: () => number,
  ) {}
  write(bytes: Uint8Array): number {
    return this.sockets.send(this.fd, bytes)
  }
  read(most = MOST_BYTES): Uint8Array | number {
    return this.sockets.receive(this.fd, most)
  }
  /** The files stay open for the program too. */
  writeFiles(bytes: Uint8Array, files: readonly number[]): number {
    return this.sockets.sendFiles(this.fd, bytes, files)
  }
  readFiles(room: number): WithFiles | number {
    return this.sockets.receiveFiles(this.fd, MOST_WITH_FILES, room)
  }
  /** Its last byte is sent. */
  finish(): void {
    this.sockets.finish(this.fd)
  }
}
export type { Stream }
