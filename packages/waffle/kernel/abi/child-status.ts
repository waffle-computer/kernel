/** The word that says what became of a child. As on Linux, its low 7 bits are the signal that ended it. */
import { ChildCode } from "./wire.ts"
import { exited, Signal } from "../tables/layout.ts"

const signalOf = (status: number): number => status & 0x7f
/** In place of a signal it says that the process has only stopped. */
export const STOPPED = 0x7f
export const stoppedBy = (signal: number): number => (signal << 8) | STOPPED
export const CONTINUED = 0xffff
/** No child: another process sent SIGCHLD. */
export const SENT = 0x10000
/** The program never began, and the errno above says why. A parent inside sees only the exit code, which is that of a shell. */
const NOT_STARTED = 0x20000
const ERRNO_SHIFT = 24
const CANNOT_START = 126
export const notStarted = (errno: number): number =>
  (errno << ERRNO_SHIFT) | NOT_STARTED | exited(CANNOT_START)
/** Why the program never began, or 0 when it did. */
export const startErrnoOf = (status: number): number =>
  status & NOT_STARTED ? status >>> ERRNO_SHIFT : 0

export function codeOf(status: number): ChildCode {
  if (status === CONTINUED) return ChildCode.CONTINUED
  if (status === SENT) return ChildCode.SENT
  if (signalOf(status) === STOPPED) return ChildCode.STOPPED
  return signalOf(status) ? ChildCode.KILLED : ChildCode.EXITED
}
/** The signal or the exit code that goes with it. */
export function valueOf(status: number): number {
  if (status === CONTINUED) return Signal.CONT
  return signalOf(status) && signalOf(status) !== STOPPED ? signalOf(status) : (status >> 8) & 0xff
}
