import { objectFreeze } from "../../proc/intrinsics/core.ts"

/** The `type` of each message a runtime Worker posts to its page. */
export const WorkerMessageType = objectFreeze({
  SLEEP_ELIGIBLE: "sleep-eligible",
  SLEEP_REFUSED: "sleep-refused",
  SLEEP_CAPTURE: "sleep-capture",
  SLEEP_EXITED: "sleep-exited",
  WAKE_READY: "wake-ready",
  WAKE_FAILED: "wake-failed",
  PAUSE_FORK: "pause-fork",
  CAPTURE: "fork-capture",
  RESTORE_READY: "restore-ready",
  RESTORE_FAILED: "restore-failed",
  COMPANION_PREPARE: "companion-prepare",
  COMPANION_ACK: "companion-ack",
  COMPANION_CANCEL: "companion-cancel",
  IMAGE_PRELOADED: "image-preloaded",
  SHARED_CONTROL_ALLOCATION: "shared-control-allocation",
  PHASE: "phase",
  TERMINAL_OUTPUT: "terminal-output",
  EXIT: "exit",
  ERROR: "error",
  CLEANUP_ERROR: "cleanup-error",
  OBSERVATION_ERROR: "observation-error",
  DEFAULT_SIGNAL: "default-signal",
  THREAD_STARTED: "thread-started",
  THREAD_RETURNED: "thread-returned",
  THREAD_ENDED: "thread-ended",
  EXEC_UNWOUND: "exec-unwound",
  IDLE_FAILED: "idle-failed",
})

/**
 * How a command's run ended. It lives here because every Worker reads it, while the rest of the
 * continuation code loads only for programs that can fork or sleep.
 */
export const CompletionKind = { EXIT: "exit", SLEEP: "sleep" } as const

/** The two output streams a guest process writes to the host. */
export const OutputStream = objectFreeze({
  STDOUT: "stdout",
  STDERR: "stderr",
} as const)
export type OutputStream = (typeof OutputStream)[keyof typeof OutputStream]
