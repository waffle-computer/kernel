/** What the suite promises about tabs that share a workspace. Nothing here asks the code under test whether it holds. */
export const TabsRule = {
  /** Whoever writes the workspace's file has its lock, and builds on what is in the file. */
  ONE_WRITER: "tabs.one-writer",
  /** A page that says it leads has the volume. */
  LEADS_WITH_VOLUME: "tabs.leads-with-the-volume",
  /** A page from before a clear of the site's data soon stops saying that it leads. */
  OLD_ENDS: "tabs.an-old-page-stops-leading",
  /** As long as somebody looks at a tab, that tab leads, or it follows the one that does. */
  SETTLES: "tabs.a-seen-tab-leads-or-follows",
  /** A tab that waits long for somebody silent says so. */
  SAYS_SILENT: "tabs.says-that-the-leader-is-silent",
  /** A follower knows whether its leader is ready. */
  KNOWS_READY: "tabs.knows-whether-the-leader-is-ready",
  /** A follower sees what its leader has published last. */
  SEES_PUBLISHED: "tabs.sees-what-is-published",
  /** Only a page that somebody looks at starts its runtime. */
  STARTS_SEEN: "tabs.only-a-seen-page-starts",
  /** A tab that nobody looks at stands in nobody's way: it waits for no volume. */
  HIDDEN_LEAVES_LINE: "tabs.a-hidden-tab-leaves-the-line",
  /** One that gives its volume up when it is hidden has none any more when the browser stops it. */
  STOPS_WITHOUT: "tabs.a-stopped-tab-has-given-its-volume-up",
  /** A tab that joins while nobody leads, or that ends, costs none of the pages that Chromium keeps for the way back. */
  LEAVES_KEPT: "tabs.leaves-kept-pages-alone",
  /** A tab that comes back goes on with its runtime, unless another tab has written or has the volume. */
  KEEPS_RUNTIME: "tabs.a-tab-that-comes-back-goes-on",
  /** A runtime that ends has saved everything, unless its files or its disk Worker are gone. And no old tab deletes the files of a new one. */
  SAVES_ALL: "tabs.saves-everything",
  /** Each lease, start and presence ends with the reason for it. */
  TELLS_WHY: "tabs.every-end-tells-its-reason",
  /** Leaving ends, and leaves nothing behind. */
  LEAVES_CLEAN: "tabs.leaves-nothing-behind",
} as const
export type TabsRule = (typeof TabsRule)[keyof typeof TabsRule]

/** The same rule can be broken in other ways, so a test asks for this one. */
export const LATE_QUESTION = "a question after the clear deletes the files of the tabs after it"

/** So a page calls a refusal for which the browser gives no error. */
export const NO_REASON = "the browser refused the site's files and gave no reason"

/** Rare states that a search has to reach, or its silence says little. */
export const TabsWitness = {
  /** Every file manager has answered Firefox and the site is empty. */
  FIREFOX_CLEAR: "tabs.firefox-cleared",
  /** Another tab leads after the first one was closed, was hidden or has crashed. */
  HANDED_OVER: "tabs.handed-over",
  /** A hidden page has its volume again, and nobody else had written. */
  CAME_BACK: "tabs.came-back",
  /** Somebody else had, so the page has joined again. */
  SUPERSEDED: "tabs.superseded",
  /** A tab waits for a leader that its browser has stopped. */
  WAITED_FOR_STOPPED: "tabs.waited-for-a-stopped-leader",
  /** A start was put off because the page was hidden. */
  PUT_OFF: "tabs.start-put-off",
  /** A leader with another version of the messages. */
  OTHER_VERSION: "tabs.followed-another-version",
  /** A page from before a clear and one from after it are open at the same time, with a runtime each. */
  OLD_AND_NEW: "tabs.old-and-new-runtimes",
  /** The disk was so slow that a page that is left could not wait for it. */
  LEFT_TOO_SOON: "tabs.left-before-the-last-save",
  /** The disk Worker made a flush that the first save needs, before anything was changed. */
  FLUSHED_AHEAD: "tabs.flushed-ahead-of-the-first-save",
} as const
export type TabsWitness = (typeof TabsWitness)[keyof typeof TabsWitness]

/** A rule was silent because of something that is no fault. A search doesn't have to reach these, but it counts them. */
export const TabsExcuse = {
  /** A seen tab neither leads nor follows, because whoever has the volume can't answer. */
  HELD_UP: "excused.whoever-has-the-volume-cannot-answer",
  /** Chromium refuses the site's files to every tab, because the site's data went between a disk Worker's question for its file and the answer. */
  BROKEN_FILES: "excused.a-clear-has-broken-the-sites-files",
  /**
   * The browser takes long to end a disk Worker, so the page takes the volume's lock away from it, and Chromium stops the page just then.
   * The next disk Worker in line soon takes the volume back, and until one comes that harms nobody.
   */
  STOPPED_TAKING: "excused.a-page-is-stopped-as-it-takes-the-lock-from-its-own-worker",
  /** The browser stops a tab when its disk Worker is done with a save, but hasn't given the volume up yet. */
  JUST_SAVED: "excused.a-tab-is-stopped-just-after-a-save",
  /**
   * Firefox can refuse an answer about files that a clear overtakes, or about one that it took. A start that had no sign from before the
   * clear by then can't tell why, so it says only what the browser said. The next tab has to start and save then.
   */
  REFUSED_START: "excused.firefox-refuses-the-files-of-a-start-in-a-clear",
  /** The site's data went between an old tab's question for its files and the answer. In Chromium that can delete what a new tab has made. */
  DELETED_FILES: "excused.a-question-from-before-a-clear-deletes-the-new-files",
} as const
export type TabsExcuse = (typeof TabsExcuse)[keyof typeof TabsExcuse]

/** In the trace when a clear has taken the site's files. */
export const FILES_GONE = { gone: "files" } as const
