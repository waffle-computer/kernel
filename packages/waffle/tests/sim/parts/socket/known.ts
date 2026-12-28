/**
 * Where the kernel does something else than Linux at a port of the internet, and nobody has repaired that yet. Both cores do this, and
 * the suite plays the one in Rust. The model does here what that core does. So a run fails once one of these is repaired there, and
 * whoever does that takes it out. What the kernel does otherwise on purpose stands at `connect` in `model.ts`.
 */
export const SocketKnown = {
  /** `shutdown` works after a reset. On Linux the connection is gone then, and it fails with `ENOTCONN`. */
  SHUT_AFTER_RESET: "known.shutdown-works-after-a-reset",
  /**
   * Bytes still come to a side that has shut down both ways itself. Who sends more than finds room there sleeps until that side
   * closes. On Linux the first bytes reset the connection, and the next write fails with `EPIPE`.
   */
  LATE_BYTES: "known.bytes-come-to-a-side-that-has-shut-down-both-ways",
} as const
