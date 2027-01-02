/** What a service asks about files and pipes over the port of its listener. Each request gets its answer here, or an errno is thrown. */
import { EAGAIN, ENOTSUP } from "../../../../../core/control/errno.ts"
import { LocalOp, type LocalSocketEvent, type LocalSocketRequest } from "../../../types/network.ts"
import { KernelError } from "../../../../tables/kernel-error.ts"
import type { ListenerFiles } from "./files.ts"

type Reply = Extract<LocalSocketEvent, { readonly op: typeof LocalOp.Reply }>
/** What a reply says beside its number and the errno. Bytes in it are nobody else's, so their buffer can go with it. */
export interface FileAnswer extends Pick<Reply, "file" | "pipe" | "count"> {
  readonly data?: Uint8Array<ArrayBuffer>
}
export type FileRequest = Exclude<LocalSocketRequest, { readonly client: number }>
type PipeRequest = Extract<
  FileRequest,
  { readonly op: typeof LocalOp.ReadPipe | typeof LocalOp.WritePipe }
>
export type FileCalls = Pick<
  ListenerFiles,
  | "closeReadFileHandle"
  | "createPipe"
  | "readAt"
  | "readPipe"
  | "release"
  | "retainReadFileHandle"
  | "writePipe"
>

export class FileRequests {
  /** Those that `cancelPipe` can end, by the number that the service has given them. */
  private readonly piping = new Map<number, AbortController>()

  constructor(private readonly files: FileCalls) {}

  async answer(request: FileRequest): Promise<FileAnswer> {
    const { files } = this
    switch (request.op) {
      case LocalOp.RetainFile:
        return { file: await files.retainReadFileHandle(request.handle) }
      case LocalOp.CloseFile:
        await files.closeReadFileHandle(request.file)
        return {}
      case LocalOp.CreatePipe:
        return { pipe: await files.createPipe() }
      case LocalOp.ReadPipe:
      case LocalOp.WritePipe:
        return this.pipe(request)
      case LocalOp.CancelPipe:
        // One that is over keeps its answer.
        this.piping.get(request.request)?.abort()
        return {}
      case LocalOp.Read:
        return { data: await files.readAt(request.handle, request.offset, request.length) }
      case LocalOp.Release:
        await files.release(request.handle)
        return {}
      default:
        // The service is another program, which may be newer.
        throw new KernelError(ENOTSUP, "no such request")
    }
  }
  private async pipe(request: PipeRequest): Promise<FileAnswer> {
    const { files, piping } = this
    const { id, handle } = request
    if (piping.has(id)) throw new KernelError(EAGAIN, "this number is in use")
    const stop = new AbortController()
    piping.set(id, stop)
    try {
      if (request.op === LocalOp.ReadPipe)
        return { data: await files.readPipe(handle, request.maxBytes, stop.signal) }
      return { count: await files.writePipe(handle, request.data, stop.signal) }
    } finally {
      piping.delete(id)
    }
  }
}
