/**
 * What is known to be wrong with tabs that share a workspace and not repaired yet. A search goes on past one of these only where
 * everything is exactly as it says here, and reaches it as a rare state then. Whoever repairs one takes it out.
 */
export const Known = {
  /**
   * A phone's tab is hidden and seen again while its disk Worker still does the last save. The page takes the volume for its own,
   * because the file is still open, and says that it leads. But the Worker closes the file all the same, and another tab gets the
   * volume. For a second or two both say that they lead. Then the first one hears that it has lost the volume, and joins again.
   * Only one of them ever writes.
   */
  TWO_LEAD: "known.two-tabs-lead-after-a-hurried-return",
  /**
   * A phone's tab is seen again, and hidden once more before it has got its volume back. Its disk Worker still waits for the
   * volume's lock then. If the browser stops the tab now, and the lock comes free, the tab that is stopped gets it. Nobody else
   * can have the volume until somebody looks at that tab again.
   */
  STOPPED_IN_LINE: "known.a-stopped-tab-gets-the-volume",
  /**
   * Somebody goes to another site in a tab whose runtime has the volume and is still starting. A page that isn't a phone's gives
   * the volume up only once its runtime has started. So the browser keeps the page together with the volume, and nobody else can
   * have it until the browser drops the page.
   */
  KEPT_WHILE_STARTING: "known.a-kept-tab-has-the-volume",
  /**
   * The site's data is cleared just while a tab starts and opens the volume's file. The tab ends, as it has to, but with the browser's own
   * error. Nothing tells the person to load the page again.
   */
  CLEARED_WHILE_OPENING: "known.a-clear-ends-a-start-with-the-browsers-error",
  /**
   * The browser begins to clear the site's data before a starting runtime has looked at its database, and the files are gone
   * after it has opened its own one. So the page never hears of the clear. It goes on as the leader until a program changes a file,
   * because only a save asks for it again. In Chromium another tab can lead beside it, with the site's new files. If the first one
   * has opened its file only after the clear, that other tab can't open it, and never gets ready.
   */
  CLEARED_UNHEARD: "known.a-page-does-not-hear-of-a-clear",
  /**
   * The disk Worker of a leader is ended while its page is stopped or busy, and another tab leads. When the page goes on, it first
   * answers a question from meanwhile, that it leads, and only then hears of its loss. The tabs that follow believe it. They show
   * nothing of the new leader until that one says something again.
   */
  FOLLOWS_THE_LAST: "known.a-follower-takes-the-last-leader-for-the-next",
  /**
   * A phone's tab is hidden while its runtime starts, so that start is given up, and the browser ends its disk Worker in the same
   * moment. The page still waits for that one's last save until the time for it is over. So long it says that it leads.
   */
  WAITS_FOR_THE_DEAD: "known.a-start-that-is-given-up-waits-for-a-dead-worker",
} as const
export type Known = (typeof Known)[keyof typeof Known]
