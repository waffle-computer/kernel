import { spawnError } from "../../start-failure.js"
import { HOST_TTY_CALLER, HOST_TTY_IMAGE_KEY } from "../../tty/caller.js"
import type { TtyParkContext } from "../../tty/controller.js"
import { ProcessErrno } from "../../types.js"
import { OwnerControlType, OwnerPageType } from "../message-types.js"
import type { OwnerControlMessage, OwnerPage } from "../service.js"
import type { OwnerRoot } from "../spawn.js"

const WASI_EIO = 29
const EMPTY_TTY_REPLY = new Uint8Array(0)

/** The page's requests on a host-held PTY master. */
type HostTtyMessage = Extract<
  OwnerControlMessage,
  {
    type:
      | typeof OwnerControlType.HOST_TTY_OPEN
      | typeof OwnerControlType.HOST_TTY_WRITE
      | typeof OwnerControlType.HOST_TTY_READ
      | typeof OwnerControlType.HOST_TTY_READ_CANCEL
      | typeof OwnerControlType.HOST_TTY_RESIZE
      | typeof OwnerControlType.HOST_TTY_CLOSE_AND_DRAIN
      | typeof OwnerControlType.HOST_TTY_CLOSE
  }
>

/** Owns host-held PTY master open/read/write/resize/cancel forwarding on `ProcessOwnerService`. */
export class OwnerHostTtyBridge {
  private readonly reads = new Map<number, { readonly root: number; readonly cancel: () => void }>()

  constructor(
    private readonly getRoot: (key: number) => OwnerRoot | undefined,
    private readonly page: OwnerPage,
  ) {}

  /** Serve one of the page's host PTY master requests. */
  handle(message: HostTtyMessage): void {
    switch (message.type) {
      case OwnerControlType.HOST_TTY_OPEN:
        return this.open(message)
      case OwnerControlType.HOST_TTY_WRITE:
        return this.write(message)
      case OwnerControlType.HOST_TTY_READ:
        return this.read(message)
      case OwnerControlType.HOST_TTY_READ_CANCEL:
        return this.cancelRead(message)
      case OwnerControlType.HOST_TTY_RESIZE:
        return this.resize(message)
      case OwnerControlType.HOST_TTY_CLOSE_AND_DRAIN:
        return this.closeAndDrain(message)
      case OwnerControlType.HOST_TTY_CLOSE:
        this.getRoot(message.root)?.ttys.closeHold(HOST_TTY_IMAGE_KEY, message.endpointId)
    }
  }

  cancelRoot(root: number): void {
    for (const [id, entry] of Array.from(this.reads)) {
      if (entry.root !== root) continue
      this.reads.delete(id)
      entry.cancel()
    }
  }

  clear(): void {
    this.reads.clear()
  }

  private postReadResult(id: number, result: number, payload?: Uint8Array): void {
    if (result < 0) {
      this.page.postMessage({
        type: OwnerPageType.HOST_TTY_READ_REPLY,
        id,
        ok: false,
        errno: -result,
      })
      return
    }
    this.page.postMessage({
      type: OwnerPageType.HOST_TTY_READ_REPLY,
      id,
      ok: true,
      bytes: payload ?? EMPTY_TTY_REPLY,
      eof: result === 0,
    })
  }

  private createReadPark(id: number, root: number): TtyParkContext {
    let settled = false
    let cancelled = false
    const cancel = (): void => {
      if (settled) return
      cancelled = true
      settled = true
      this.postReadResult(id, 0)
    }
    return {
      onPark: () => {
        this.reads.set(id, { root, cancel })
      },
      tryClaim: () => !settled && !cancelled,
      isCancelled: () => cancelled,
      complete: (result, payload) => {
        if (settled) return
        settled = true
        this.reads.delete(id)
        this.postReadResult(id, result, payload)
      },
    }
  }

  open(
    message: Extract<OwnerControlMessage, { type: typeof OwnerControlType.HOST_TTY_OPEN }>,
  ): void {
    const root = this.getRoot(message.root)
    if (!root) {
      this.page.postMessage({
        type: OwnerPageType.HOST_TTY_OPENED,
        id: message.id,
        ok: false,
        errno: ProcessErrno.SRCH,
      })
      return
    }
    try {
      const opened = root.ttys.openHostMaster(message.cols, message.rows, {
        ...(message.owner ? { owner: message.owner } : {}),
        ...(message.console ? { console: true } : {}),
      })
      this.page.postMessage({
        type: OwnerPageType.HOST_TTY_OPENED,
        id: message.id,
        ok: true,
        slot: opened.slot,
        generation: opened.generation,
        endpointId: opened.endpointId,
      })
    } catch (error) {
      this.page.postMessage({
        type: OwnerPageType.HOST_TTY_OPENED,
        id: message.id,
        ok: false,
        errno: spawnError(error).errno,
      })
    }
  }

  write(
    message: Extract<OwnerControlMessage, { type: typeof OwnerControlType.HOST_TTY_WRITE }>,
  ): void {
    const root = this.getRoot(message.root)
    if (!root) {
      this.page.postMessage({
        type: OwnerPageType.HOST_TTY_WRITTEN,
        id: message.id,
        ok: false,
        consumed: 0,
        errno: ProcessErrno.SRCH,
      })
      return
    }
    try {
      const op = root.ttys.write(HOST_TTY_CALLER, message.endpointId, message.bytes, true)
      const ok = op.kind === "done" && op.result >= 0
      const consumed = ok ? op.result : 0
      this.page.postMessage({
        type: OwnerPageType.HOST_TTY_WRITTEN,
        id: message.id,
        ok,
        consumed,
        ...(ok ? {} : { errno: op.kind === "done" ? -op.result : WASI_EIO }),
      })
    } catch (error) {
      this.page.postMessage({
        type: OwnerPageType.HOST_TTY_WRITTEN,
        id: message.id,
        ok: false,
        consumed: 0,
        errno: spawnError(error).errno,
      })
    }
  }

  read(
    message: Extract<OwnerControlMessage, { type: typeof OwnerControlType.HOST_TTY_READ }>,
  ): void {
    const root = this.getRoot(message.root)
    if (!root) {
      this.postReadResult(message.id, 0)
      return
    }
    const park = this.createReadPark(message.id, message.root)
    try {
      const op = root.ttys.read(
        HOST_TTY_CALLER,
        message.endpointId,
        message.maxBytes,
        false,
        park,
        true,
      )
      if (op.kind === "done") this.postReadResult(message.id, op.result, op.payload)
    } catch (error) {
      this.reads.delete(message.id)
      this.postReadResult(message.id, -spawnError(error).errno)
    }
  }

  cancelRead(
    message: Extract<OwnerControlMessage, { type: typeof OwnerControlType.HOST_TTY_READ_CANCEL }>,
  ): void {
    const pending = this.reads.get(message.id)
    if (!pending) return
    this.reads.delete(message.id)
    pending.cancel()
    this.getRoot(message.root)?.ttys.pruneCancelledWaiters()
  }

  resize(
    message: Extract<OwnerControlMessage, { type: typeof OwnerControlType.HOST_TTY_RESIZE }>,
  ): void {
    const root = this.getRoot(message.root)
    if (!root) return
    try {
      root.ttys.resizeHostMaster(message.endpointId, message.cols, message.rows)
    } catch {
      /* Ignore resize after host master close. */
    }
  }

  closeAndDrain(
    message: Extract<
      OwnerControlMessage,
      { type: typeof OwnerControlType.HOST_TTY_CLOSE_AND_DRAIN }
    >,
  ): void {
    this.getRoot(message.root)?.ttys.beginHostCloseAndDrain(message.endpointId)
  }

  retainTransfer(
    message: Extract<OwnerControlMessage, { type: typeof OwnerControlType.TTY_RETAIN_TRANSFER }>,
    resolveHolder: (root: OwnerRoot, imageKey: number) => number | undefined,
  ): void {
    const root = this.getRoot(message.root)
    const isHost = message.imageKey === HOST_TTY_IMAGE_KEY
    const holder = root && !isHost ? resolveHolder(root, message.imageKey) : undefined
    if (!root || (!isHost && holder === undefined)) {
      this.page.postMessage({
        type: OwnerPageType.TTY_TRANSFER_RETAINED,
        id: message.id,
        ok: false,
        errno: ProcessErrno.SRCH,
      })
      return
    }
    try {
      const transfer = isHost
        ? root.ttys.retainHostSlaveTransfer(message.endpointId)
        : root.ttys.retainTransfer(holder!, message.endpointId)
      this.page.postMessage({
        type: OwnerPageType.TTY_TRANSFER_RETAINED,
        id: message.id,
        ok: true,
        transfer,
      })
    } catch (error) {
      this.page.postMessage({
        type: OwnerPageType.TTY_TRANSFER_RETAINED,
        id: message.id,
        ok: false,
        errno: spawnError(error).errno,
      })
    }
  }
}
