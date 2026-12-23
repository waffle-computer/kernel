import { ProcessError, ProcessErrno } from "../core/control/errors.ts"
export { ProcessError, ProcessErrno } from "../core/control/errors.ts"
import { objectFreeze } from "./intrinsics.ts"
import type { StartFailure } from "./start-errno.ts"

export const Signal = objectFreeze({
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGILL: 4,
  SIGTRAP: 5,
  SIGABRT: 6,
  SIGBUS: 7,
  SIGFPE: 8,
  SIGKILL: 9,
  SIGUSR1: 10,
  SIGSEGV: 11,
  SIGUSR2: 12,
  SIGPIPE: 13,
  SIGALRM: 14,
  SIGTERM: 15,
  SIGSTKFLT: 16,
  SIGCHLD: 17,
  SIGCONT: 18,
  SIGSTOP: 19,
  SIGTSTP: 20,
  SIGTTIN: 21,
  SIGTTOU: 22,
  SIGURG: 23,
  SIGXCPU: 24,
  SIGXFSZ: 25,
  SIGVTALRM: 26,
  SIGPROF: 27,
  SIGWINCH: 28,
  SIGIO: 29,
  SIGPWR: 30,
  SIGSYS: 31,
  SIGRTMIN: 34,
  SIGRTMAX: 64,
})

/** `ProgramLoadState.kind`: how far a registered program's module load has come. A program
 * collection adds `REMOVED` once its member is gone. */
export const ProgramLoadKind = objectFreeze({
  REGISTERED: "registered",
  PREPARING: "preparing",
  LOADED: "loaded",
  ERROR: "error",
  REMOVED: "removed",
} as const)

/** @public What happens to the rest of the tree when the command's first process ends. */
export const CommandLeaderExit = objectFreeze({ JOIN: "join", STOP: "stop" })
export type CommandLeaderExit = (typeof CommandLeaderExit)[keyof typeof CommandLeaderExit]
export type ProcessSignal = number
export type Signal = ProcessSignal
/** How a process ended: it exited, a signal ended it, or it never started. */
export const ProcessExitKind = objectFreeze({
  EXITED: "exited",
  SIGNALED: "signaled",
  START_FAILED: "start-failed",
})
/** The exit kinds that carry a status code the process itself produced. */
export type ProcessCompletionKind = typeof ProcessExitKind.EXITED | typeof ProcessExitKind.SIGNALED
export type ProcessExit = Readonly<
  | {
      kind: ProcessCompletionKind
      code: number
      status: number
    }
  | { kind: typeof ProcessExitKind.START_FAILED; code: number; error: StartFailure; status: null }
>
export function checkedSignal(signal: number): ProcessSignal {
  if (!Number.isInteger(signal) || signal < 1 || signal > 64 || signal === 32 || signal === 33) {
    throw new ProcessError(ProcessErrno.INVAL, `invalid signal ${signal}`)
  }
  return signal
}
