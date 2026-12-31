/** What a program calls at its terminal. */
import type { Ioctl } from "../../../../kernel/tables/termios.ts"

/** What a try has read. */
export interface Got {
  /** So many bytes, or an errno below 0. */
  readonly count: number
  /** The call keeps them and waits for more. */
  readonly goesOn: boolean
}
/**
 * A program makes one call at a time, and tries it until it has an answer. `WOULD_BLOCK` says that it has to wait first, until
 * somebody wakes it or the time is `until`.
 */
export interface TerminalCalls {
  readonly until: number
  /** A call begins. It prints so many bytes. */
  begin(bytes?: number): void
  /** It is over, or a signal breaks it off. */
  end(): void
  /** Prints from `done` on, as much as there is room for. How many bytes that was, or an errno below 0. */
  write(bytes: Uint8Array, done: number): number
  read(into: Uint8Array): Got
  /** `told` is for the terminal. Without it, `argument` goes with the request. 0, or an errno below 0. */
  ask(asked: Ioctl, told: Int32Array | undefined, argument: number): number
  /** Waits until there is room to print. */
  pollRoom(): number
}
