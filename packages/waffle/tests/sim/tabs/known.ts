/**
 * What is known to be wrong with tabs that share a workspace and not repaired yet. A search goes on past one of these only where
 * everything is exactly as it says here, and reaches it as a rare state then. Whoever repairs one takes it out.
 */
export const Known = {
  /**
   * A phone's tab is hidden while its runtime starts, or the browser keeps a page that is left just then. So that start is given up,
   * and the browser ends its disk Worker in the same moment. The page still waits for that one's last save until the time for it is
   * over. So long it says that it leads. When the browser has stopped the tab for so long that the time is over anyway, the page ends
   * that Worker itself, and still waits for up to two seconds.
   */
  WAITS_FOR_THE_DEAD: "known.a-start-that-is-given-up-waits-for-a-dead-worker",
} as const
export type Known = (typeof Known)[keyof typeof Known]
