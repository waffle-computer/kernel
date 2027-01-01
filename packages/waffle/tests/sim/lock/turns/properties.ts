export const TurnProperty = {
  /** The page marks a busy lock unless another Worker changed it first. */
  ASKED: "turn.asked",
  /** Each page call gets the lock unless it may give up, and reports which happened. */
  ANSWERED: "page.answered",
  /** Only the Worker that the page wants to end is told to stop. */
  STOPPED: "turn.stopped",
} as const
/** The retired writer's lock went straight to a waiter. Only the handoff orders require this. */
export const TO_WAITER = "lock.retired-writer-to-waiter"
export const Moment = {
  /** A Worker went away after waking but before getting the lock. */
  WOKEN_AND_GONE: "lock.woken-and-gone",
  /** The page took back a half-finished change. */
  UNDONE: "lock.undone",
  /** A page call gave up or threw while another call was pending. */
  GAVE_UP_BESIDE: "page.gave-up-beside",
  THREW_BESIDE: "page.threw-beside",
} as const
