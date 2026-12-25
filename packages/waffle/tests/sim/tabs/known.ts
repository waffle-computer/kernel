/**
 * What is known to be wrong with tabs that share a workspace and not repaired yet. A search goes on past one of these only where
 * everything is exactly as it says here, and reaches it as a rare state then. Whoever repairs one takes it out.
 */
export const Known = {
  /**
   * A phone's tab is hidden while its runtime starts, so that start is given up, and the browser ends its disk Worker in the same
   * moment. The page still waits for that one's last save until the time for it is over. So long it says that it leads. When the
   * browser has stopped the tab for so long that the time is over anyway, the page ends that Worker itself, and still waits for up
   * to two seconds.
   */
  WAITS_FOR_THE_DEAD: "known.a-start-that-is-given-up-waits-for-a-dead-worker",
  /**
   * A follower waits in line for the volume, only to hear that it is free. When its turn comes while its page is busy, it keeps the
   * lock until the page has time. A tab that comes back meanwhile gives up after a second and begins a new runtime. So its programs
   * end, although nobody else has used the volume.
   */
  LOSES_TO_THE_LINE: "known.a-busy-follower-costs-a-tab-its-runtime",
  /**
   * A page that joins takes the volume's lock for a moment, to see whether it is free. One that is hidden and busy just then can be
   * stopped before it has heard the answer. In Chromium it keeps the lock, and no other tab can start until somebody looks at it or
   * closes it.
   */
  STOPPED_WHILE_LOOKING: "known.a-hidden-tab-is-stopped-with-the-lock-that-it-looked-at",
} as const
export type Known = (typeof Known)[keyof typeof Known]
