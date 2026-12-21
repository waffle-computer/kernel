import type { BootOutcome } from "../../../proc/directory/boot-state.js"
import { OwnerControlType, OwnerPageType } from "../../../proc/owner/message-types.js"
import type { AdoptedAutoReapedChild } from "../../../proc/owner/sigchld.js"
import type { OwnerControlMessage, OwnerPageMessage } from "../../../proc/owner/service.js"
import type { TtyTransferRecord } from "../../../proc/tty/controller.js"
import { ProcessErrno, ProcessError } from "../../../proc/types.js"

const WASI_EIO = 29

function isLiteralTrue(value: unknown): boolean {
  return value === true
}

export interface HostTtyOpenOptions {
  readonly owner?: { readonly uid: number; readonly gid: number }
  readonly console?: boolean
}

export interface HostTtyOpenReply {
  readonly slot: number
  readonly generation: number
  readonly endpointId: number
}

export interface HostTtyReadReply {
  readonly bytes: Uint8Array
  readonly eof: boolean
}

export interface OwnerControlRequester {
  request<T>(
    pending: Map<number, { resolve(value: T): void; reject(error: unknown): void }>,
    root: number,
    build: (id: number) => OwnerControlMessage,
  ): Promise<T>
  postQuietly(message: OwnerControlMessage): void
}

export function requestHostTtyOpen(
  requester: OwnerControlRequester,
  pending: Map<number, { resolve(value: unknown): void; reject(error: unknown): void }>,
  root: number,
  cols: number,
  rows: number,
  options?: HostTtyOpenOptions,
): Promise<HostTtyOpenReply> {
  return requester.request(pending, root, (id) => ({
    type: OwnerControlType.HOST_TTY_OPEN,
    id,
    root,
    cols,
    rows,
    ...(options?.owner ? { owner: options.owner } : {}),
    ...(options?.console ? { console: true } : {}),
  })) as Promise<HostTtyOpenReply>
}

export function requestHostTtyWrite(
  requester: OwnerControlRequester,
  pending: Map<number, { resolve(value: unknown): void; reject(error: unknown): void }>,
  root: number,
  endpointId: number,
  bytes: Uint8Array,
): Promise<number> {
  return requester.request(pending, root, (id) => ({
    type: OwnerControlType.HOST_TTY_WRITE,
    id,
    root,
    endpointId,
    bytes,
  })) as Promise<number>
}

export function requestHostTtyRead(
  requester: OwnerControlRequester,
  pending: Map<number, { resolve(value: unknown): void; reject(error: unknown): void }>,
  root: number,
  endpointId: number,
  maxBytes: number,
): { readonly id: number; readonly promise: Promise<HostTtyReadReply> } {
  let requestId = 0
  const promise = requester.request(pending, root, (id) => {
    requestId = id
    return { type: OwnerControlType.HOST_TTY_READ, id, root, endpointId, maxBytes }
  }) as Promise<HostTtyReadReply>
  return { id: requestId, promise }
}

export function requestBootForceStop(
  requester: OwnerControlRequester,
  pending: Map<number, { resolve(value: BootOutcome): void; reject(error: unknown): void }>,
  root: number,
): Promise<BootOutcome> {
  return requester.request(pending, root, (id) => ({
    type: OwnerControlType.BOOT_FORCE_STOP,
    id,
    root,
  }))
}

export function rejectPendingControls(
  maps: readonly Map<number, { reject(error: unknown): void }>[],
  error: unknown,
): void {
  for (const map of maps) {
    const entries = Array.from(map.values())
    map.clear()
    for (const pending of entries) pending.reject(error)
  }
}

export function settleHostTtyReply(
  pendingMap: Map<number, { resolve(value: unknown): void; reject(error: unknown): void }>,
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
  const pending = pendingMap.get(message.id)
  if (!pending) return
  pendingMap.delete(message.id)
  if (!message.ok) {
    pending.reject(new ProcessError(message.errno ?? WASI_EIO, "host tty request failed"))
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

export function settleTtyTransferRetainReply(
  pendingMap: Map<
    number,
    { resolve(value: TtyTransferRecord): void; reject(error: unknown): void }
  >,
  message: Extract<OwnerPageMessage, { type: typeof OwnerPageType.TTY_TRANSFER_RETAINED }>,
): void {
  const pending = pendingMap.get(message.id)
  if (!pending) return
  pendingMap.delete(message.id)
  if (message.ok && message.transfer) pending.resolve(message.transfer)
  else pending.reject(new ProcessError(message.errno ?? ProcessErrno.BADF, "tty retain failed"))
}

export interface ConfirmSettlement {
  readonly pid: number
  readonly job: number
  readonly autoReaped: boolean
  readonly adoptedAutoReaped?: readonly AdoptedAutoReapedChild[]
}

export function settleConfirmReply(
  pendingMap: Map<
    number,
    { resolve(value: ConfirmSettlement): void; reject(error: unknown): void }
  >,
  message: Extract<OwnerPageMessage, { type: typeof OwnerPageType.PROCESS_CONFIRMED }>,
): void {
  const pending = pendingMap.get(message.id)
  if (!pending) return
  pendingMap.delete(message.id)
  const autoReaped = isLiteralTrue(message.autoReaped)
  pending.resolve({
    pid: message.pid,
    job: message.job,
    autoReaped,
    ...(message.adoptedAutoReaped ? { adoptedAutoReaped: message.adoptedAutoReaped } : {}),
  })
}

export function settleExecTurnReply(
  pendingMap: Map<number, { resolve(value: number): void; reject(error: unknown): void }>,
  message: Extract<
    OwnerPageMessage,
    { type: typeof OwnerPageType.EXEC_COMMITTED | typeof OwnerPageType.EXEC_SEALED }
  >,
): void {
  const pending = pendingMap.get(message.id)
  if (!pending) return
  pendingMap.delete(message.id)
  if (isLiteralTrue(message.ok))
    pending.resolve(message.type === OwnerPageType.EXEC_COMMITTED ? message.fatal : 0)
  else
    pending.reject(new ProcessError(message.errno ?? ProcessErrno.SRCH, `${message.type} failed`))
}

export interface SignalSettlement {
  readonly found: boolean
  readonly delivered: boolean
  readonly pids: readonly number[]
  readonly fatalPids: readonly number[]
}

export function settleSignalResultReply(
  pendingMap: Map<number, { resolve(value: SignalSettlement): void; reject(error: unknown): void }>,
  message: Extract<OwnerPageMessage, { type: typeof OwnerPageType.SIGNAL_RESULT }>,
): void {
  const pending = pendingMap.get(message.id)
  if (!pending) return
  pendingMap.delete(message.id)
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

function rejectPendingControl(
  map: Map<number, { reject(error: unknown): void }>,
  id: number,
  detail: string,
): void {
  const pending = map.get(id)
  map.delete(id)
  pending?.reject(new ProcessError(ProcessErrno.SRCH, detail))
}

export function rejectUnsentControl(
  message: OwnerControlMessage,
  pending: {
    readonly execTurns: Map<number, { reject(error: unknown): void }>
    readonly confirms: Map<number, { reject(error: unknown): void }>
    readonly bootForceStops: Map<number, { reject(error: unknown): void }>
    readonly signals: Map<number, { reject(error: unknown): void }>
    readonly ttyRetains: Map<number, { reject(error: unknown): void }>
    readonly hostTty: Map<number, { reject(error: unknown): void }>
    readonly dropSignalfdMask: (id: number) => void
  },
): void {
  if (
    message.type === OwnerControlType.EXEC_COMMIT ||
    message.type === OwnerControlType.EXEC_SEAL
  ) {
    rejectPendingControl(pending.execTurns, message.id, `${message.type} was not sent`)
    return
  }
  if (message.type === OwnerControlType.CONFIRM_PROCESS) {
    rejectPendingControl(pending.confirms, message.id, "confirm-process was not sent")
    return
  }
  if (message.type === OwnerControlType.BOOT_FORCE_STOP) {
    rejectPendingControl(pending.bootForceStops, message.id, "boot-force-stop was not sent")
    return
  }
  if (
    message.type === OwnerControlType.SIGNAL_PID ||
    message.type === OwnerControlType.SIGNAL_JOB ||
    message.type === OwnerControlType.SIGNAL_TARGETS
  ) {
    rejectPendingControl(pending.signals, message.id, "signal request was not sent")
    return
  }
  if (message.type === OwnerControlType.TTY_RETAIN_TRANSFER) {
    rejectPendingControl(pending.ttyRetains, message.id, "tty transfer request was not sent")
    return
  }
  if (
    message.type === OwnerControlType.HOST_TTY_OPEN ||
    message.type === OwnerControlType.HOST_TTY_WRITE ||
    message.type === OwnerControlType.HOST_TTY_READ
  ) {
    rejectPendingControl(pending.hostTty, message.id, "host tty request was not sent")
    return
  }
  if (message.type === OwnerControlType.SIGNALFD_SET_MASK) {
    pending.dropSignalfdMask(message.id)
    return
  }
  if (
    (message.type === OwnerControlType.EPOLL_WATCH_SIGNAL ||
      message.type === OwnerControlType.EPOLL_WATCH_TTY) &&
    message.id !== undefined
  ) {
    pending.dropSignalfdMask(message.id)
  }
}
