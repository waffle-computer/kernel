export const FAILURE = "injected process service loss"
const failed = `process owner failed: ${FAILURE}`

/** What `console-owner-failure.ts` must see: one reason everywhere, and both terminals ended. */
export const reported = {
  read: failed,
  forceStop: failed,
  result: failed,
  secondTerminalBytes: 0,
  closedAgain: ["fulfilled", "fulfilled"],
}
