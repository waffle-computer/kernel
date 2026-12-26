/** What is known to be wrong at a terminal and not repaired yet. Whoever repairs it takes it out. */
export const TerminalKnown = {
  /**
   * Only the core in TypeScript. A `read` in the mode `TIMED` waits for more keys, and its time runs. Then all of the input is thrown
   * away, and no other key comes until the time is over. The call answers 0, which says to the program that there will never be any more
   * input. It has to wait for the next key, as with the core in Rust and on Linux.
   */
  END_OF_DROPPED_INPUT: "known.read-ends-after-its-input-was-dropped",
} as const
