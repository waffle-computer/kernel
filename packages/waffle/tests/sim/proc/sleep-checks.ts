export const SleepCheck = {
  /** The program ends as it was told to, and only then. */
  END: "sleep.ends-as-told",
  /** It gets each line once and in order, and still knows what it read before. */
  LINES: "sleep.keeps-its-input-and-memory",
  /** It handles a signal once for each time it was sent, or fewer when they pile up. */
  SIGNALS: "sleep.handles-its-signals",
  DISPOSAL: "sleep.disposal-succeeds",
  /** No Worker, port, timer, wait or shared memory outlives the runtime. */
  CLEAN: "sleep.leaves-nothing-behind",
} as const

export const SleepWitness = {
  SLEPT: "sleep.slept",
  SLEPT_AGAIN: "sleep.slept-after-a-wake",
  WOKE: "sleep.woke",
  WOKE_AFTER_FAILURE: "sleep.woke-after-a-failed-wake",
  STOPPED_WAKING: "sleep.stopped-during-a-wake",
  STOPPED_STUCK: "sleep.stopped-a-wake-without-its-code",
  KILLED_WAKING: "sleep.killed-during-a-wake",
  KILLED_STUCK: "sleep.killed-a-wake-without-its-code",
  DISPOSED_WAKING: "sleep.disposed-during-a-wake",
  DISPOSED_STUCK: "sleep.disposed-a-wake-without-its-code",
} as const
