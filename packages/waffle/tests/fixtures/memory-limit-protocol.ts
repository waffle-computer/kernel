import { EAGAIN, ENOMEM } from "../../core/control/errno.js"

/** What the guest does for each stdin byte. It answers every one with an i32 on stdout. */
export const MemoryRequest = {
  /** Nothing: zero. */
  ANSWER: "a",
  /** `fork` a child that exits at once: zero after the wait, or the negative errno. */
  FORK: "f",
  /** `spawn` a program with a memory of its own: the wait's result, or the negative errno. */
  SPAWN: "s",
  /** `exec` a program with a memory of its own, which answers zero itself, or the negative errno. */
  EXEC: "x",
} as const
export type MemoryRequest = (typeof MemoryRequest)[keyof typeof MemoryRequest]

export const MemoryGuest = {
  PRIVATE: "/bin/memory-private",
  /** Imports a shared memory, as a program with threads does. The page makes its children's. */
  THREADED: "/bin/memory-threaded",
  CHILD: "/bin/memory-child",
  /** What `exec` starts. It answers once by itself and then like `PRIVATE`. */
  REPLACED: "/bin/memory-replaced",
  /** Two threads: one takes the requests and the other counts, so every answer shows both run. */
  MAIN_CALLS: "/bin/memory-main-calls",
  SECOND_CALLS: "/bin/memory-second-calls",
} as const
export type MemoryGuest = (typeof MemoryGuest)[keyof typeof MemoryGuest]

/** `wait_job` writes a kind and a value; the guest answers with both in one number. */
export const KIND_SCALE = 1000
const START_FAILED = 2

export const DONE = 0
export const REFUSED_FORK = -ENOMEM
export const REFUSED_EXEC = -ENOMEM
/** The page has memory, but the kernel runs as many programs as it can. */
export const FORK_AT_PROGRAM_LIMIT = -EAGAIN
/** Small VFS guest-lane cap used so Chromium and Firefox both hit the kernel limit before memory exhaustion. */
export const PROGRAM_LIMIT_LANES = 16
/** The spawned child never started, for want of a memory. */
export const REFUSED_START = START_FAILED * KIND_SCALE + ENOMEM
