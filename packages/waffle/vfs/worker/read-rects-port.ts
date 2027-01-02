import { Errno, VfsErrnoError, type ErrnoCode } from "../errno.js"
import type { ReadRectsRequest } from "../../kernel/page/types/files.js"

/** The page's half of the port, `kernel/page/api/pixels/port.ts`, uses the same ones. */
export const ReadRectsPortMessageKind = Object.freeze({
  REQUEST: "readRects",
  REPLY: "readRectsReply",
  CLOSED: "closed",
} as const)

interface ReadRectsPortRequest {
  readonly type: typeof ReadRectsPortMessageKind.REQUEST
  readonly id: number
  readonly request: ReadRectsRequest
}

type ReadRectsPortResponse =
  | {
      readonly type: typeof ReadRectsPortMessageKind.REPLY
      readonly id: number
      readonly ok: true
      readonly buffer: ArrayBuffer
    }
  | {
      readonly type: typeof ReadRectsPortMessageKind.REPLY
      readonly id: number
      readonly ok: false
      readonly errno: number
      readonly message: string
    }
  | {
      readonly type: typeof ReadRectsPortMessageKind.CLOSED
    }

/**
 * @public Consumer-side client over a private VFS `readRects` `MessagePort` (usable from page or Worker).
 * Each call returns one transferred `ArrayBuffer` containing tightly packed damaged rows.
 */
export class VfsReadRectsClient {
  private readonly pending = new Map<
    number,
    { readonly resolve: (buffer: ArrayBuffer) => void; readonly reject: (error: Error) => void }
  >()
  private nextId = 1
  private closed = false

  constructor(private readonly port: MessagePort) {
    this.port.onmessage = (event: MessageEvent) => {
      this.handleMessage(event.data)
    }
    this.port.start()
  }

  readRects(request: ReadRectsRequest): Promise<ArrayBuffer> {
    if (this.closed) {
      return Promise.reject(new VfsErrnoError(Errno.EBADF, "VFS readRects port is closed"))
    }
    const id = this.nextId++
    return new Promise<ArrayBuffer>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      const msg: ReadRectsPortRequest = {
        type: ReadRectsPortMessageKind.REQUEST,
        id,
        request,
      }
      try {
        this.port.postMessage(msg)
      } catch (error) {
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.port.onmessage = null
    this.failPending(new VfsErrnoError(Errno.EBADF, "VFS readRects port is closed"))
    try {
      this.port.close()
    } catch {
      // Best effort.
    }
  }

  private handleMessage(raw: unknown): void {
    if (!raw || typeof raw !== "object") return
    const msg = raw as Partial<ReadRectsPortResponse>
    if (msg.type === ReadRectsPortMessageKind.CLOSED) {
      this.close()
      return
    }
    if (msg.type !== ReadRectsPortMessageKind.REPLY || typeof msg.id !== "number") return
    const waiter = this.pending.get(msg.id)
    if (!waiter) return
    this.pending.delete(msg.id)
    if (msg.ok === true && msg.buffer instanceof ArrayBuffer) {
      waiter.resolve(msg.buffer)
      return
    }
    const failure = msg as { readonly errno?: unknown; readonly message?: unknown }
    const errno = typeof failure.errno === "number" ? (failure.errno as ErrnoCode) : Errno.EIO
    const message = typeof failure.message === "string" ? failure.message : "readRects failed"
    waiter.reject(new VfsErrnoError(errno, message))
  }

  private failPending(error: Error): void {
    const waiters = Array.from(this.pending.values())
    this.pending.clear()
    for (const waiter of waiters) waiter.reject(error)
  }
}
