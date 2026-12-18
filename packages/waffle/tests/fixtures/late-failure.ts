export const LATE_FAILURE_CHANNEL = "late-failure"

/** How the Worker's own JavaScript fails. */
export const LateFailure = { REJECTION: "rejection", ERROR: "error" } as const
export type LateFailure = (typeof LateFailure)[keyof typeof LateFailure]
