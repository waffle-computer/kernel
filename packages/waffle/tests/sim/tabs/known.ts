/**
 * What is known to be wrong with tabs that share a workspace and not repaired yet. A search goes on past one of these only where
 * everything is exactly as it says here, and reaches it as a rare state then. Whoever repairs one takes it out.
 */
export const Known = {
  /**
   * A phone's tab is hidden and seen again while its disk Worker still does the last save. The page takes the volume for its own,
   * because the file is still open, and says that it leads. But the Worker closes the file all the same, and another tab gets the
   * volume. For a second or two both say that they lead. Then the first one hears that it has lost the volume, and joins again.
   * The same can happen to any page that the browser has kept for the way back.
   * Only one of them ever writes. When the first one is left before that, it can't save what has changed since, and says so.
   */
  TWO_LEAD: "known.two-tabs-lead-after-a-hurried-return",
  /**
   * A phone's tab is seen again, and hidden once more before it has got its volume back. Its disk Worker still waits for the
   * volume's lock then. If the browser stops the tab now, and the lock comes free, the tab that is stopped gets it. Nobody else
   * can have the volume until somebody looks at that tab again.
   */
  STOPPED_IN_LINE: "known.a-stopped-tab-gets-the-volume",
  /**
   * The same, but its disk Worker has the lock already and can't open the file yet, because the browser hasn't freed the last
   * owner's. It goes on trying for up to eight seconds, although the tab is hidden, and keeps the lock meanwhile.
   */
  STOPPED_WHILE_OPENING: "known.a-stopped-tab-has-the-lock-and-no-file",
  /**
   * A page that wants to know whether somebody has the volume asks for its lock, and has it for a moment if it is free. A hidden page
   * that is still joining asks too. If the browser stops it before it has heard the answer, it keeps the lock. Nobody else can have
   * the volume until somebody looks at that tab again.
   */
  STOPPED_WHILE_ASKING: "known.a-stopped-page-has-asked-for-the-volume",
  /**
   * Somebody goes to another site in a tab whose runtime has the volume and is still starting. A page that isn't a phone's gives
   * the volume up only once its runtime has started. So the browser keeps the page together with the volume, and nobody else can
   * have it until the browser drops the page.
   */
  KEPT_WHILE_STARTING: "known.a-kept-tab-has-the-volume",
  /**
   * The site's data is cleared just while a tab starts and opens the volume's file. The tab ends, as it has to, but with the browser's
   * own error, or in Chromium with the advice to restart the browser. Nothing tells the person to load the page again. In WebKit that
   * takes up to eight seconds, because the kernel tries for so long to open the file, and a tab that comes back and opens its file once
   * more goes on as the leader until then.
   */
  CLEARED_WHILE_OPENING: "known.a-clear-ends-a-start-with-the-browsers-error",
  /**
   * The browser begins to clear the site's data before a starting runtime has looked at its database, and the files are gone
   * after it has opened its own one. So the page never hears of the clear. It goes on as the leader until a program changes a file,
   * because only a save asks for it again. In Chromium another tab can lead beside it, with the site's new files.
   */
  CLEARED_UNHEARD: "known.a-page-does-not-hear-of-a-clear",
  /**
   * In Chromium, a tab that was starting before a clear opens the site's new file, with a lock that means nothing to newer tabs.
   * Whoever loads the site now gets the new lock and says that it leads, but can't open the file. So it never gets ready, and ends
   * once it has waited long enough. It is like that until somebody closes the first tab.
   */
  OLD_TAB_HAS_NEW_FILE: "known.a-tab-from-before-a-clear-has-the-new-file",
  /**
   * The disk Worker of a leader is ended while its page is stopped or busy, and another tab leads. When the page goes on, it first
   * answers a question from meanwhile, that it leads, and only then hears of its loss. The tabs that follow believe it. They show
   * nothing of the new leader until that one says something again. In Chromium the same happens with a leader from before a clear
   * that has not heard of it: its lock means nothing any more, but it still answers, and tabs follow it even after it has ended.
   */
  FOLLOWS_THE_LAST: "known.a-follower-takes-the-last-leader-for-the-next",
  /**
   * A phone's tab is hidden while its runtime starts, so that start is given up, and the browser ends its disk Worker in the same
   * moment. The page still waits for that one's last save until the time for it is over. So long it says that it leads. When the
   * browser has stopped the tab for so long that the time is over anyway, the page ends that Worker itself, and still waits for up
   * to two seconds.
   */
  WAITS_FOR_THE_DEAD: "known.a-start-that-is-given-up-waits-for-a-dead-worker",
  /**
   * A tab comes back and is refused its volume, because another tab has it. It hears of that only once its disk Worker is really
   * gone. If it leaves before that, it says that not everything was saved, although all of it was.
   */
  REPORTS_NO_LOSS: "known.a-tab-reports-a-loss-that-is-none",
  /**
   * The disk Worker of a tab that starts gets the volume while its page is busy. When the page goes on, it first hears old words of
   * the last leader. It finds the volume's lock taken, by its own Worker, and believes them. So it gives its start up and follows a
   * leader that is gone, until its Worker has ended. Then it starts again.
   */
  TAKES_OWN_LOCK: "known.a-tab-takes-its-own-lock-for-its-leaders",
} as const
export type Known = (typeof Known)[keyof typeof Known]
