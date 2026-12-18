// The `runtime_fs.sem_*` imports (docs/host-abi.md#named-semaphores). The filesystem kernel holds
// the count; these validate guest arguments and wait.
import { EAGAIN, ETIMEDOUT } from "../control/errno.js"
import { RestartClass, RestartError, runInterruptibleImport } from "../control/signal-restart.js"
import type { EventFdFileSystem, SemaphoreFileSystem } from "../filesystem.js"
import { NodeKinds } from "../node-kinds.js"
import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../rights.js"
import {
  CLOCK_MONOTONIC,
  CLOCK_REALTIME,
  EACCES,
  EBADF,
  EFAULT,
  EINTR,
  EINVAL,
  ENOSYS,
  nowNs,
  SUCCESS,
  type WasiState,
} from "./constants.js"
import { openedDescriptor } from "./descriptor-call.js"
import { isInterruptPending } from "./poll-locks.js"
import { SemWaitMode } from "./semaphore-constants.js"
import {
  isSharedSingleInt32,
  runUnifiedWaitLoop,
  WaitLoopStatus,
  WaitProbeKind,
  WaitWordKind,
  type SelectedWaitWord,
} from "./wait-loop.js"

const ATTACH_RIGHTS = RIGHT_FD_READ | RIGHT_FD_WRITE
/** The watch token of a take that must not enroll. */
const NO_WATCH = 0

function writesWord(state: WasiState, ptr: number): boolean {
  return ptr + Uint32Array.BYTES_PER_ELEMENT <= state.memory.bytes().length
}

/** runtime_fs.sem_attach: open the tmpfs file `fd` names as a semaphore of this process. */
export function semAttach(state: WasiState, fd: number, outId: number): number {
  const { semaphores } = state.opts.fs
  if (!semaphores) return ENOSYS
  outId >>>= 0
  if (!writesWord(state, outId)) return EFAULT
  const entry = openedDescriptor(state.descriptors, fd >>> 0)
  if (!entry) return EBADF
  if ((entry.rightsBase & ATTACH_RIGHTS) !== ATTACH_RIGHTS) return EACCES
  if (entry.resource.kind !== NodeKinds.FILE) return EINVAL
  const attached = semaphores.attach(entry.resource.handle)
  if ("error" in attached) return attached.error
  state.memory.view().setUint32(outId, attached.id, true)
  return SUCCESS
}

/** runtime_fs.sem_detach */
export function semDetach(state: WasiState, id: number): number {
  return state.opts.fs.semaphores?.detach(id >>> 0) ?? ENOSYS
}

/** runtime_fs.sem_post */
export function semPost(state: WasiState, id: number): number {
  return state.opts.fs.semaphores?.post(id >>> 0) ?? ENOSYS
}

/** runtime_fs.sem_getvalue */
export function semGetvalue(state: WasiState, id: number, out: number): number {
  const { semaphores } = state.opts.fs
  if (!semaphores) return ENOSYS
  out >>>= 0
  if (!writesWord(state, out)) return EFAULT
  const read = semaphores.value(id >>> 0)
  if ("error" in read) return read.error
  state.memory.view().setUint32(out, read.value, true)
  return SUCCESS
}

function selectWaitWord(state: WasiState): SelectedWaitWord {
  const { park, directoryWake, interrupt } = state.opts
  if (isSharedSingleInt32(park)) return { kind: WaitWordKind.PARK, word: park }
  if (isSharedSingleInt32(directoryWake))
    return { kind: WaitWordKind.DIRECTORY, word: directoryWake }
  return { kind: WaitWordKind.LEGACY, word: interrupt, mixedSources: true }
}

/**
 * Take one unit, waiting for a post until `deadlineNs` on the monotonic clock. The failed take
 * enrolls the lane in the same kernel turn, and the loop samples the lane's event word around it,
 * so no post is missed. A unit that is ready wins over a pending signal. The enrollment ends
 * before this returns, so a signal handler that runs next may post.
 */
function waitForUnit(
  state: WasiState,
  semaphores: SemaphoreFileSystem,
  events: EventFdFileSystem,
  id: number,
  deadlineNs: bigint | undefined,
): number {
  const { opts } = state
  const watchToken = events.nextWaitToken()
  let enrolled = false
  let disarmWatchKick: (() => void) | undefined
  const outcome = runUnifiedWaitLoop<number>({
    selectWord: () => selectWaitWord(state),
    armWatchKick: () => {
      disarmWatchKick = events.armWatchKick()
    },
    eventNotifyWord: () => events.eventNotifyWord(),
    checkFatal: opts.checkFatal ?? opts.checkActive,
    parkIfStopped: opts.parkIfJobStopped,
    isInterrupted: () => isInterruptPending(opts),
    readyBeforeSignal: true,
    deadlineNs,
    probe: () => {
      const errno = semaphores.take(id, watchToken)
      // Only a wait for a unit enrolls, and taking one ends the enrollment.
      if (errno === EAGAIN) enrolled = true
      if (errno === SUCCESS) enrolled = false
      if (errno !== EAGAIN) return { kind: WaitProbeKind.READY, value: errno }
      return { kind: WaitProbeKind.PENDING }
    },
    wait: opts.wait,
    sleep: (ms) => opts.sleep(ms),
    cleanup: () => {
      disarmWatchKick?.()
      if (enrolled) events.eventFdUnwatch(watchToken)
    },
  })
  if (outcome.status === WaitLoopStatus.READY) return outcome.value
  return outcome.status === WaitLoopStatus.TIMEOUT ? ETIMEDOUT : EINTR
}

function monotonicDeadline(realtimeNs: bigint): bigint {
  return nowNs(CLOCK_MONOTONIC) + (BigInt.asIntN(64, realtimeNs) - nowNs(CLOCK_REALTIME))
}

/**
 * runtime_fs.sem_wait. A signal handler ends a wait with a deadline whatever its action. Without a
 * deadline the first handler that runs decides, and ends the wait unless its action has
 * `SA_RESTART`, as in Linux's futex wait. A cancel ends either wait.
 */
export function semWait(state: WasiState, id: number, mode: number, deadlineNs: bigint): number {
  const { semaphores, events } = state.opts.fs
  if (!semaphores || !events) return ENOSYS
  id >>>= 0
  if (mode === SemWaitMode.TRY) return semaphores.take(id, NO_WATCH)
  if (mode !== SemWaitMode.WAIT && mode !== SemWaitMode.UNTIL) return EINVAL
  const deadline = mode === SemWaitMode.UNTIL ? monotonicDeadline(deadlineNs) : undefined
  const restartClass = deadline === undefined ? RestartClass.SYS : RestartClass.NOHAND
  return runInterruptibleImport(
    state.opts.signalDispatcher,
    () => {
      const errno = waitForUnit(state, semaphores, events, id, deadline)
      if (errno === EINTR) throw new RestartError(restartClass)
      return errno
    },
    () => EINTR,
  )
}
