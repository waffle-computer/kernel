/**
 * What is known to be wrong with tabs that share a workspace and not repaired yet. A search goes on past one of these only where
 * everything is exactly as it says here, and reaches it as a rare state then. Whoever repairs one takes it out.
 */
export const Known = {
  /**
   * A phone's tab is hidden and seen again while its disk Worker still does the last save. The page takes the volume for its own,
   * because the file is still open, and says that it leads. But the Worker closes the file all the same, and another tab gets the
   * volume. For about a second both say that they lead. Then the first one hears that it has lost the volume, and joins again.
   * Only one of them ever writes.
   */
  TWO_LEAD: "known.two-tabs-lead-after-a-hurried-return",
  /**
   * A phone's tab is seen again, and hidden once more before it has got its volume back. Its disk Worker still waits for the
   * volume's lock then. If the browser stops the tab now, and the lock comes free, the tab that is stopped gets it. Nobody else
   * can have the volume until somebody looks at that tab again.
   */
  STOPPED_IN_LINE: "known.a-stopped-tab-gets-the-volume",
} as const
export type Known = (typeof Known)[keyof typeof Known]
