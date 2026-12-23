import { Errno, VfsErrnoError, isVfsErrnoError, type ErrnoCode } from "../errno.js"
import type { ReadRectsRequest } from "../../kernel/page/types/files.js"

const ReadRectsPortMessageKind = Object.freeze({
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
 * Kernel-side handler for a private `MessagePort` that serves file-scoped `readRects` calls
 * directly to a consumer Worker (e.g. a display Worker) without exposing any guest SAB.
 */
export class VfsReadRectsPortHost {
  private closed = false

  constructor(
    private readonly port: MessagePort,
    private readonly execute: (request: ReadRectsRequest) => Promise<ArrayBuffer>,
  ) {
    this.port.onmessage = (event: MessageEvent) => {
      void this.handleMessage(event.data)
    }
    this.port.start()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.port.onmessage = null
    try {
      this.port.postMessage({ type: ReadRectsPortMessageKind.CLOSED })
    } catch {
      // Peer already closed.
    }
    try {
      this.port.close()
    } catch {
      // Best effort.
    }
  }

  private async handleMessage(raw: unknown): Promise<void> {
    if (this.closed || !raw || typeof raw !== "object") return
    const msg = raw as Partial<ReadRectsPortRequest>
    if (
      msg.type !== ReadRectsPortMessageKind.REQUEST ||
      typeof msg.id !== "number" ||
      !msg.request
    ) {
      return
    }
    try {
      const buffer = await this.execute(msg.request)
      if (this.closed) return
      const reply: ReadRectsPortResponse = {
        type: ReadRectsPortMessageKind.REPLY,
        id: msg.id,
        ok: true,
        buffer,
      }
      this.port.postMessage(reply, [buffer])
    } catch (error) {
      if (this.closed) return
      const errno = isVfsErrnoError(error) ? error.errno : Errno.EIO
      const message = error instanceof Error ? error.message : String(error)
      const reply: ReadRectsPortResponse = {
        type: ReadRectsPortMessageKind.REPLY,
        id: msg.id,
        ok: false,
        errno,
        message,
      }
      this.port.postMessage(reply)
    }
  }
}

/**
 * Consumer-side client over a private VFS `readRects` `MessagePort` (usable from page or Worker).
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
