/**
 * What is known to be wrong at a terminal and not repaired yet. Whoever repairs one of these takes it out. Both are only in the core in
 * TypeScript, and both are about a `read` that begins in the mode `TIMED` and waits for more keys.
 */
export const TerminalKnown = {
  /**
   * Its time runs, and then all of the input is thrown away. When the time is over and there is nothing that the call can take, it
   * answers 0. That says to the program that there will never be any more input. Other keys may have come since, such as letters without
   * a new line after somebody has asked for whole lines. The call has to wait on, as with the core in Rust and on Linux.
   */
  END_OF_DROPPED_INPUT: "known.read-ends-after-its-input-was-dropped",
  /**
   * Somebody asks for whole lines meanwhile. Then one line ends the call, although it is shorter than the least count. With the core in
   * Rust and on Linux the call goes on until it has that many bytes or its time is over.
   */
  LINE_ENDS_A_READ: "known.line-ends-a-read-that-asks-for-more",
} as const
