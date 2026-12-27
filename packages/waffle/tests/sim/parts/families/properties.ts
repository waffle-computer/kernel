export const FamilyProperty = {
  WAIT: "families.wait",
  CHILD: "families.child",
  STATUS: "families.status",
  SIGNAL: "families.signal",
  FIRST: "families.before-blocking",
  NEWS: "families.sigchld",
  RESUME: "families.continue",
  LEFT: "families.left",
} as const

export const Moment = {
  SLEPT: "families.waited",
  READY: "families.already-ended",
  EMPTY: "families.nothing-yet",
  ADOPTED: "families.adopted",
  RESUMED: "families.resumed",
  BURIED: "families.buried",
  EARLY: "families.handled-before-blocking",
  LATE: "families.handled-by-survivor",
  WAITED: "families.taken-in-a-signal-wait",
} as const

export const Order = {
  INHERITED: "families.asleep-when-it-inherits-an-ended-child",
  BETWEEN: "families.ended-between-check-and-sleep",
  MASK: "families.mask-during-send",
  LEAVING: "families.sent-during-thread-exit",
  CUT: "families.died-with-lock-in-exit",
  ZOMBIE: "families.only-a-zombie",
  STOPPED: "families.slept-while-stopped",
  CONTINUED: "families.continued-before-it-slept",
  PASSED: "families.passed-on-by-a-thread-that-leaves",
} as const
