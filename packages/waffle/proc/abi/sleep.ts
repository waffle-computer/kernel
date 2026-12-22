import { WasmSleepImport } from "../../memory/wasm-format.js"
import { EAGAIN, ENOSYS, SUCCESS } from "../../core/control/errno.js"
import {
  SLEEP_YIELD_RC,
  SleepWaitKind,
  type SleepEndpoint,
  type SleepHooks,
  type SleepWait,
} from "../../core/control/sleep.js"
import type { Wasi } from "../../core/wasi.js"
import { EVENTTYPE_FD_READ, type SupportedClock } from "../../core/wasi/constants.js"
import type { PreparedPoll } from "../../core/wasi/poll-locks.js"
import { SleepDeadline, SleepWithdrawal } from "../../core/wasi/sleep-deadline.js"
import type { TerminalRead } from "../../core/wasi/stream-transfer.js"
import { arrayAppend, isInstance } from "../intrinsics.ts"
import { TtyEndpoint, ttyReadMaxBytes } from "../tty/endpoint.js"
import { runMaskedPoll } from "./ppoll.js"
import type { SignalHandlerBackend } from "./signal-handlers.js"

const NO_SLEEP_ID = 0

export interface SleepHost {
  /** The same Preview 1 adapter the image uses for ordinary reads and polls. */
  readonly wasi?: Wasi
  readonly sleep?: SleepHooks
  /** Optional deterministic clock shared by sleep deadlines and clock_nanosleep. */
  nowNs?(clock: SupportedClock): bigint
}

type Retry = ReturnType<SleepHooks["retry"]>
type Deadline = (wait: SleepWait) => SleepDeadline
type WaitOperation = (wasi: Wasi, retry: Retry, deadline: Deadline | undefined) => number

interface TerminalCall {
  /** One attempt. Signals can start several in one call. */
  readonly read: TerminalRead
  /** The call ends. It gives up the place its last attempt left at the terminal, if any. */
  abandon(): void
}

/** A retry gets exactly one owner decision before caught signals can cancel the request.
 * From a wake or an interruption on, the terminal keeps the read's place for the next attempt. */
function terminalCall(
  backend: SignalHandlerBackend,
  retry: Retry,
  deadline: Deadline | undefined,
): TerminalCall {
  let probe = retry !== undefined
  let kept: TtyEndpoint | undefined
  const sleepId = retry?.sleepId ?? NO_SLEEP_ID

  function attempt(stream: TtyEndpoint, chunks: readonly Uint8Array[], nonblocking: boolean) {
    if (retry) kept = stream
    if (probe) {
      backend.checkFatal()
      backend.parkIfStopped?.()
      backend.checkFatal()
      probe = false
      const result = stream.readWakeProbe(chunks, sleepId, nonblocking)
      if (result !== -EAGAIN || nonblocking) return result
    }
    if (nonblocking) return
    const sleep =
      deadline && stream.canSleepRead()
        ? deadline({
            kind: SleepWaitKind.READ,
            endpointId: stream.endpointId,
            generation: stream.generation,
            maxBytes: ttyReadMaxBytes(chunks),
          })
        : undefined
    if (retry) return stream.readWakeBlock(chunks, sleepId, sleep)
    if (!sleep) return
    kept = stream
    return stream.readSleep(chunks, sleep)
  }

  function abandon() {
    const stream = kept
    kept = undefined
    stream?.abandonRead()
  }

  return {
    abandon,
    read(stream, chunks, nonblocking) {
      if (!isInstance(stream, TtyEndpoint)) return
      const result = attempt(stream, chunks, nonblocking)
      // An ordinary read takes over.
      if (result === undefined) abandon()
      // An answer ends the place. A nonblocking retry gets one even without bytes.
      else if (result >= 0 || result === -EAGAIN) kept = undefined
      return result
    },
  }
}

/** The call ends when it returns or when a handler leaves it, such as by `longjmp`. A read that
 * withdrew to sleep goes on after the wake. */
function endingCall(call: TerminalCall, operation: () => number): number {
  try {
    const result = operation()
    call.abandon()
    return result
  } catch (error) {
    if (!isInstance(error, SleepWithdrawal)) call.abandon()
    throw error
  }
}

function pollDeadline(
  wasi: Wasi,
  prepared: PreparedPoll,
  previousMask: bigint | undefined,
  deadline: Deadline,
): SleepDeadline | undefined {
  const { subscriptions, clocks, immediate } = prepared
  if (clocks.length || immediate.length || !subscriptions.length) return
  const endpoints: SleepEndpoint[] = []
  for (let index = 0; index < subscriptions.length; index++) {
    const sub = subscriptions[index]!
    if (sub.type !== EVENTTYPE_FD_READ) return
    const stream = wasi.descriptors.get(sub.fd)?.resource
    if (!isInstance(stream, TtyEndpoint) || !stream.canSleepPoll()) return
    arrayAppend(endpoints, { endpointId: stream.endpointId, generation: stream.generation })
  }
  return deadline({
    kind: SleepWaitKind.POLL,
    endpoints,
    ...(previousMask === undefined ? {} : { previousMask }),
  })
}

/** Consume the critical section before validation. Only a withdrawn wait can create another. */
function runWait(host: SleepHost, backend: SignalHandlerBackend, operation: WaitOperation): number {
  const { wasi, sleep } = host
  if (!wasi) return -ENOSYS
  if (!sleep) return operation(wasi, undefined, undefined)
  const retry = sleep.retry()
  const dispatcher = backend.dispatcher
  const eligible = () =>
    !dispatcher?.dispatching &&
    !dispatcher?.isInCriticalSection &&
    !wasi.state.opts.threaded &&
    !wasi.descriptors.inForkChild &&
    sleep.eligible()
  if (retry?.refused || !eligible()) return operation(wasi, retry, undefined)
  try {
    return operation(wasi, retry, (wait) => new SleepDeadline(sleep, wait, eligible, host.nowNs))
  } catch (error) {
    if (!isInstance(error, SleepWithdrawal)) throw error
    sleep.control.clear(error.token)
    sleep.yield(error.wait, error.token)
    return SLEEP_YIELD_RC
  }
}

export function createSleepImports(
  host: SleepHost,
  backend: SignalHandlerBackend,
  result: (operation: () => number) => number,
) {
  const invoke = (operation: WaitOperation) => result(() => runWait(host, backend, operation))

  return {
    [WasmSleepImport.READ]: (fd: number, iovs: number, count: number, out: number) =>
      invoke((wasi, retry, deadline) => {
        const read = (terminal?: TerminalRead) =>
          wasi.fdRead(fd >>> 0, iovs >>> 0, count >>> 0, out >>> 0, terminal)
        const call = retry || deadline ? terminalCall(backend, retry, deadline) : undefined
        const errno = call ? endingCall(call, () => read(call.read)) : read()
        return errno === SUCCESS ? SUCCESS : -errno
      }),
    [WasmSleepImport.PPOLL]: (
      subs: number,
      events: number,
      count: number,
      out: number,
      mask: number,
    ) =>
      invoke((wasi, retry, deadline) =>
        runMaskedPoll(
          wasi.state,
          backend,
          subs >>> 0,
          events >>> 0,
          count >>> 0,
          out >>> 0,
          mask >>> 0,
          {
            retry: retry?.wait.kind === SleepWaitKind.POLL ? retry.wait : undefined,
            deadline:
              deadline &&
              ((prepared, previous) => pollDeadline(wasi, prepared, previous, deadline)),
          },
        ),
      ),
  }
}
