/** Which signal a handler runs for, whichever core makes the calls: the host starts handlers, and the core says what they take. */
import { Signal } from "../abi/wire.ts"

/** A process as far as its handlers go. */
interface Handler {
  readonly slot: number
  /** The signal of the handler that runs, or 0 before it is taken. */
  handled: number
}
/** What the tables say of the signals that wait. */
interface Pending {
  /** The handler of one of these signals is due, one bit each. */
  isDue(slot: number, signals: number): boolean
}

/** The signals that ask a program to end, one bit each. */
const ENDING = [Signal.HUP, Signal.INT, Signal.QUIT, Signal.TERM].reduce(
  (bits, signal) => bits | (1 << signal),
  0,
)

/** A handler is about to run. What this answers is called when it is over, and says whether its signal asked the program to end. */
export function handling(p: Handler): () => boolean {
  const outer = p.handled
  p.handled = 0
  return () => {
    const signal = p.handled
    p.handled = outer
    return ((ENDING >> signal) & 1) !== 0
  }
}
/** The program has taken this one. When the call of a handler takes several, the first counts. */
export function handles(p: Handler, signal: number): void {
  p.handled ||= signal
}
/** A signal waits that asks the program to end, and the program would run a handler for it. */
export function isAskedToEnd(kernel: Pending, p: Handler): boolean {
  return kernel.isDue(p.slot, ENDING)
}
