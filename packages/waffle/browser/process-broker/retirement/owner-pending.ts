import { OwnerControlType, OwnerPageType } from "../../../proc/owner/message-types.js"
import type { OwnerControlMessage, OwnerPageMessage } from "../../../proc/owner/service.js"
import type { TtyTransferRecord } from "../../../proc/tty/controller.js"
import { ProcessErrno, ProcessError } from "../../../proc/types.js"

interface PendingResolver<T> {
  resolve(value: T): void
  reject(error: unknown): void
}

export interface ConfirmProcessResult {
  readonly pid: number
  readonly job: number
  readonly autoReaped: boolean
}

export interface PendingOwnerSignalResult {
  readonly found: boolean
  readonly delivered: boolean
  readonly pids: readonly number[]
  readonly fatalPids: readonly number[]
}

function isLiteralTrue(value: unknown): boolean {
  return value === true
}

function rejectAllFrom<T>(map: Map<number, PendingResolver<T>>, error: unknown): void {
  const entries = Array.from(map.values())
  map.clear()
  for (const pending of entries) pending.reject(error)
}

function dropPending<T>(map: Map<number, PendingResolver<T>>, id: number, error: Error): void {
  const pending = map.get(id)
  if (!pending) return
  map.delete(id)
  pending.reject(error)
}

/** Tracks pending internal page-to-owner control requests and settles or rejects them cleanly. */
export class OwnerPendingControls {
  readonly execTurns = new Map<number, PendingResolver<number>>()
  readonly confirms = new Map<number, PendingResolver<ConfirmProcessResult>>()
  readonly signalfdMasks = new Map<number, PendingResolver<void>>()
  readonly signalRequests = new Map<number, PendingResolver<PendingOwnerSignalResult>>()
  readonly ttyRetains = new Map<number, PendingResolver<TtyTransferRecord>>()
  readonly hostTty = new Map<number, PendingResolver<unknown>>()

  rejectAll(error: unknown): void {
    rejectAllFrom(this.execTurns, error)
    rejectAllFrom(this.confirms, error)
    rejectAllFrom(this.signalRequests, error)
    rejectAllFrom(this.ttyRetains, error)
    rejectAllFrom(this.hostTty, error)
    rejectAllFrom(this.signalfdMasks, error)
  }

  dropUnsent(message: OwnerControlMessage): void {
    if (
      message.type === OwnerControlType.EXEC_COMMIT ||
      message.type === OwnerControlType.EXEC_SEAL
    ) {
      dropPending(
        this.execTurns,
        message.id,
        new ProcessError(ProcessErrno.SRCH, `${message.type} was not sent`),
      )
      return
    }
    if (message.type === OwnerControlType.CONFIRM_PROCESS) {
      dropPending(
        this.confirms,
        message.id,
        new ProcessError(ProcessErrno.SRCH, "confirm-process was not sent"),
      )
      return
    }
    if (message.type === OwnerControlType.SIGNALFD_SET_MASK) {
      dropPending(
        this.signalfdMasks,
        message.id,
        new ProcessError(ProcessErrno.SRCH, "signalfd-set-mask was not sent"),
      )
      return
    }
    if (
      message.type === OwnerControlType.SIGNAL_PID ||
      message.type === OwnerControlType.SIGNAL_JOB ||
      message.type === OwnerControlType.SIGNAL_TARGETS
    ) {
      dropPending(
        this.signalRequests,
        message.id,
        new ProcessError(ProcessErrno.SRCH, "signal request was not sent"),
      )
      return
    }
    if (message.type === OwnerControlType.TTY_RETAIN_TRANSFER) {
      dropPending(
        this.ttyRetains,
        message.id,
        new ProcessError(ProcessErrno.SRCH, "tty transfer request was not sent"),
      )
      return
    }
    if (
      message.type === OwnerControlType.HOST_TTY_OPEN ||
      message.type === OwnerControlType.HOST_TTY_WRITE ||
      message.type === OwnerControlType.HOST_TTY_READ
    ) {
      dropPending(
        this.hostTty,
        message.id,
        new ProcessError(ProcessErrno.SRCH, "host tty request was not sent"),
      )
    }
  }

  settleSignalfdMaskAck(
    message: Extract<OwnerPageMessage, { type: typeof OwnerPageType.SIGNALFD_MASK_ACK }>,
  ): void {
    const pending = this.signalfdMasks.get(message.id)
    if (!pending) return
    this.signalfdMasks.delete(message.id)
    pending.resolve()
  }

  settleHostTty(
    message: Extract<
      OwnerPageMessage,
      {
        type:
          | typeof OwnerPageType.HOST_TTY_OPENED
          | typeof OwnerPageType.HOST_TTY_WRITTEN
          | typeof OwnerPageType.HOST_TTY_READ_REPLY
      }
    >,
  ): void {
    const pending = this.hostTty.get(message.id)
    if (!pending) return
    this.hostTty.delete(message.id)
    if (!message.ok) {
      pending.reject(new ProcessError(message.errno ?? 29, "host tty request failed"))
      return
    }
    if (message.type === OwnerPageType.HOST_TTY_OPENED) {
      pending.resolve({
        slot: message.slot!,
        generation: message.generation!,
        endpointId: message.endpointId!,
      })
      return
    }
    if (message.type === OwnerPageType.HOST_TTY_WRITTEN) {
      pending.resolve(message.consumed)
      return
    }
    pending.resolve({
      bytes: message.bytes ?? new Uint8Array(0),
      eof: message.eof === true,
    })
  }

  settleTtyTransferRetain(
    message: Extract<OwnerPageMessage, { type: typeof OwnerPageType.TTY_TRANSFER_RETAINED }>,
  ): void {
    const pending = this.ttyRetains.get(message.id)
    if (!pending) return
    this.ttyRetains.delete(message.id)
    if (message.ok && message.transfer) pending.resolve(message.transfer)
    else pending.reject(new ProcessError(message.errno ?? ProcessErrno.BADF, "tty retain failed"))
  }

  settleConfirm(
    message: Extract<OwnerPageMessage, { type: typeof OwnerPageType.PROCESS_CONFIRMED }>,
  ): void {
    const pending = this.confirms.get(message.id)
    if (!pending) return
    this.confirms.delete(message.id)
    pending.resolve({
      pid: message.pid,
      job: message.job,
      autoReaped: isLiteralTrue(message.autoReaped),
    })
  }

  settleExecTurn(
    message: Extract<
      OwnerPageMessage,
      { type: typeof OwnerPageType.EXEC_COMMITTED | typeof OwnerPageType.EXEC_SEALED }
    >,
  ): void {
    const pending = this.execTurns.get(message.id)
    if (!pending) return
    this.execTurns.delete(message.id)
    if (isLiteralTrue(message.ok)) {
      pending.resolve(message.type === OwnerPageType.EXEC_COMMITTED ? message.fatal : 0)
      return
    }
    pending.reject(new ProcessError(message.errno ?? ProcessErrno.SRCH, `${message.type} failed`))
  }

  settleSignalResult(
    message: Extract<OwnerPageMessage, { type: typeof OwnerPageType.SIGNAL_RESULT }>,
  ): void {
    const pending = this.signalRequests.get(message.id)
    if (!pending) return
    this.signalRequests.delete(message.id)
    if (isLiteralTrue(message.ok)) {
      pending.resolve({
        found: isLiteralTrue(message.found),
        delivered: isLiteralTrue(message.delivered),
        pids: message.pids,
        fatalPids: message.fatalPids,
      })
      return
    }
    pending.reject(new ProcessError(message.errno ?? ProcessErrno.INVAL, "signal delivery failed"))
  }
}
