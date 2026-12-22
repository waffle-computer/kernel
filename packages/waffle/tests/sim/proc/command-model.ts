import type { ProcessExit } from "../../../proc/types.js"

/** What the processes of a command told broke a promise. */
export class BrokenPromise extends Error {
  override readonly name = "BrokenPromise"
  constructor(
    readonly check: string,
    message: string,
  ) {
    super(message)
  }
}

/**
 * Knows from the plan alone what the processes of a command may do. It compares that with what they
 * told their terminal, and throws a `BrokenPromise` when the two do not fit.
 */
export interface CommandModel {
  /** Some process may still run. */
  readonly hasRunning: boolean
  /** The user began to send this signal to the whole command. */
  signalled(signal: number): void
  /** One more line that a process told, in the order in which the terminal got them. */
  read(line: unknown): void
  /** The command ended so, and every line was read. */
  end(exit: ProcessExit | null | Error): void
}
