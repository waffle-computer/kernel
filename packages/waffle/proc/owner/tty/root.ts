import type { directoryState } from "../../directory.js"
import type { TtyCaller } from "../../tty/caller.js"
import { TtyController } from "../../tty/controller.js"
import { Signal } from "../../types.js"
import {
  deliverTtyGroupSignal,
  deliverTtySessionLeaderSignal,
  hasLiveSessionGroup,
} from "../groups.js"
import { publishControllingTty } from "../procfs.js"
import type { GuestSignalOutcome } from "../signals.js"
import type { OwnerRoot } from "../spawn.js"
import { isLogicalProcessStopped, isOrphanedProcessGroupLive, wakeRootTtyWaiters } from "../stop.js"
import { isTtyCallerSignalIgnoredOrBlocked, isTtyCallerSignalPending } from "./guest.js"

interface TerminalHost {
  root(): OwnerRoot | undefined
  notice(outcome: GuestSignalOutcome): void
  row(key: number): ReturnType<typeof directoryState> | undefined
  threadInterrupted(key: number): boolean
  allocateTransferId(): number
  resolveCaller(key: number): TtyCaller | undefined
  notify(slot: number): void
}

/** Connect terminal readiness and job control to the current owner root and its live images. */
export function rootTerminals(
  ttyTable: SharedArrayBuffer,
  directory: SharedArrayBuffer,
  host: TerminalHost,
) {
  return new TtyController(ttyTable, {
    signalGroup: (sessionId, pgid, signal, caller) => {
      const root = host.root()
      if (!root) return undefined
      const outcome = deliverTtyGroupSignal(root, sessionId, pgid, signal, caller)
      if (outcome.pids.length > 0) host.notice(outcome)
      return {
        callerStopped: outcome.callerStopped,
        callerHandled: outcome.callerHandled,
      }
    },
    signalSessionLeader: (sessionId, signal) => {
      const root = host.root()
      if (!root) return
      const outcome = deliverTtySessionLeaderSignal(root, sessionId, signal)
      if (outcome.pids.length > 0) host.notice(outcome)
    },
    hasLiveGroupInSession: (sessionId, pgid) => hasLiveSessionGroup(directory, sessionId, pgid),
    isSigttinIgnoredOrBlocked: (caller) =>
      caller.forkChild
        ? caller.forkChildSigttinSuppressed === true
        : isTtyCallerSignalIgnoredOrBlocked(caller, Signal.SIGTTIN, host.row),
    isSigttouIgnoredOrBlocked: (caller) =>
      caller.forkChild
        ? caller.forkChildSigttouSuppressed === true
        : isTtyCallerSignalIgnoredOrBlocked(caller, Signal.SIGTTOU, host.row),
    isOrphanedProcessGroup: (sessionId, pgid) =>
      isOrphanedProcessGroupLive(directory, sessionId, pgid),
    isCallerStopped: (caller) => {
      const root = host.root()
      return root ? isLogicalProcessStopped(root, caller.logicalPid) : false
    },
    isCallerInterrupted: (caller) =>
      isTtyCallerSignalPending(caller, host.row) || host.threadInterrupted(caller.imageKey),
    allocateTransferId: host.allocateTransferId,
    resolveCaller: host.resolveCaller,
    onSlotNotify: (slot) => {
      wakeRootTtyWaiters(host.root())
      host.notify(slot)
    },
    onControllingTty: (pid, slot) => publishControllingTty(directory, pid, slot),
  })
}
