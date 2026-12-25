/**
 * What is known to be wrong with tabs that share a workspace and not repaired yet. A search goes on past one of these only where
 * everything is exactly as it says here, and reaches it as a rare state then. Whoever repairs one takes it out.
 */
export const Known = {
  /**
   * The site's data is cleared just while a tab starts and opens the volume's file. The tab ends, as it has to, but with the browser's
   * own error, or in Chromium with the advice to restart the browser. Nothing tells the person to load the page again. In WebKit that
   * takes up to eight seconds, because the kernel tries for so long to open the file, and a tab that comes back and opens its file once
   * more goes on as the leader until then. In Chromium the file can also be the new one, which
   * a newer tab has open: then the tab leads by its old lock for five seconds, and ends because the file is still held.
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
} as const
export type Known = (typeof Known)[keyof typeof Known]
