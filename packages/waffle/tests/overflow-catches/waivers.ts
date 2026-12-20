/** A `catch` that may keep a stack overflow, and why that is right there. */
export interface WaivedCatch {
  readonly file: string
  readonly scope: string
  /** How many of them the scope has. */
  readonly count: number
  readonly reason: string
}

const Reason = {
  AFTER_GUEST:
    "Runs after the guest left, from the top of the Worker's stack, and reports every error.",
  BEFORE_GUEST: "Runs before the guest's first instruction, from the top of the Worker's stack.",
  TEXT: "Only makes the text of a message about another error, which leaves unchanged.",
  OWNER: "Runs in the Worker that owns the processes, where no guest code runs.",
  PROMISE: "Runs from a promise, at the top of the stack, with no import below it.",
} as const

const waived = (file: string, scope: string, reason: string, count = 1): WaivedCatch => ({
  file,
  scope,
  count,
  reason,
})

export const waivedCatches: readonly WaivedCatch[] = [
  waived("browser/worker.ts", "bootstrapAllocated.outcomeSettled", Reason.AFTER_GUEST),
  waived("browser/worker.ts", "bootstrapAllocated.selectCompletion", Reason.AFTER_GUEST),
  waived("browser/worker.ts", "bootstrapAllocated.finishThreadImage.attempt", Reason.AFTER_GUEST),
  waived("browser/worker.ts", "bootstrapAllocated.finishOwned.attempt", Reason.AFTER_GUEST),
  waived("browser/worker.ts", "bootstrapAllocated.finishOwned", Reason.AFTER_GUEST),
  waived(
    "browser/worker.ts",
    "bootstrapAllocated",
    "The end of every error that left the guest. `finishError` makes an overflow a `SIGSEGV`.",
  ),
  waived("browser/worker/stdio.ts", "closeDiscardedStdio", Reason.AFTER_GUEST),
  waived("browser/worker/stdio.ts", "disposeProcessDescriptors", Reason.AFTER_GUEST, 3),
  waived("browser/preview1-worker.ts", "", Reason.AFTER_GUEST),
  waived("browser/worker/held-guest.ts", "holdGuest", Reason.BEFORE_GUEST),
  waived("browser/worker/preview1.ts", "preview1BootstrapExecutor", Reason.BEFORE_GUEST),
  waived("browser/worker/process-bindings.ts", "captureOperations", Reason.BEFORE_GUEST),
  waived("proc/filesystem-codec.ts", "installWorkerBindings.cleanup", Reason.BEFORE_GUEST),
  waived("proc/filesystem-codec.ts", "installWorkerBindings", Reason.BEFORE_GUEST),
  waived(
    "browser/worker/restore.ts",
    "restoreCommand",
    "Until the grant the child has not begun, and an overflow fails its parent's `fork`.",
  ),
  waived("browser/worker/completion.ts", "describeWorkerError", Reason.TEXT),
  waived("core/control/error-causes.ts", "reportWithCauses", Reason.TEXT),
  waived("core/control/error-causes.ts", "readMember", Reason.TEXT),
  waived("core/control/error-causes.ts", "rawText", Reason.TEXT),
  waived("core/control/error-causes.ts", "read", Reason.TEXT),
  waived("core/control/error-causes.ts", "describeFailures", Reason.TEXT),
  waived("proc/start-diagnostic.ts", "property", Reason.TEXT),
  waived("proc/start-failure.ts", "startFailure", Reason.TEXT),
  waived("proc/outcome.ts", "publishDiagnostic", Reason.TEXT),
  waived("proc/outcome.ts", "settleUnavailableDiagnostic", Reason.TEXT),
  waived("proc/owner/signals.ts", "adoptImageTtyTransfers", Reason.OWNER),
  waived("proc/owner/signals.ts", "failRejectedImage", Reason.OWNER, 2),
  waived("browser/gpu/transport.ts", "LogicalReader.read", "Runs in the page's GPU service only."),
  waived("browser/notification-wait.ts", "NotificationWaitScope.observeLifetime", Reason.PROMISE),
  waived("browser/notification-wait.ts", "NotificationWaitScope.arm", Reason.PROMISE),
  waived("core/lifetime.ts", "identifyHolder.hold", Reason.PROMISE),
  waived("vfs/runtime-bridge.ts", "loadRelayChunk", Reason.PROMISE),
  waived(
    "vfs/locks.ts",
    "VfsLockManager.attemptWaiter",
    "Hands the error itself to the waiter's promise.",
  ),
  waived(
    "browser/gpu/guest.ts",
    "createSharedRegistry.retireShared",
    "Ignores it only for `dispose`, which runs after the guest left.",
  ),
  waived("browser/gpu/guest.ts", "createLocalRegistry.dispose", Reason.AFTER_GUEST),
  waived(
    "core/control/guest-exit.ts",
    "GuestExit.#raise",
    "Raises the trap a second time, and lets the engine's own error out.",
  ),
  waived(
    "core/memory-views.ts",
    "lastingBuffer",
    "Goes on with the memory's plain buffer, which is correct, only slower.",
  ),
  waived(
    "interrupt/wait.ts",
    "createSupervisedWaitImports.resumeWait",
    "Keeps it only when the process has ended already, and then the wait traps.",
  ),
  waived(
    "proc/intrinsics/core.ts",
    "isStackExhaustion",
    "The check itself. An overflow in it leaves from the caller's own stack check.",
  ),
]
