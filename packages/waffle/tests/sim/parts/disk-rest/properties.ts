export const RestProperty = {
  /** What a program was told that it has changed is there. */
  KEPT: "disk-rest.kept",
  /** Something would be lost, and the tab has a note of it before it may end. */
  HEARD: "disk-rest.heard",
  /** Everything is saved, and nobody says that something is lost. */
  QUIET: "disk-rest.quiet",
} as const
/** Only in some plans. */
export const RestExtra = {
  /** While the disk Worker waits in line, programs wake it at most once. */
  ONCE: "disk-rest.woken-once",
  /** A page that is left notes what was changed before that. */
  LEFT: "disk-rest.note-of-a-page-that-is-left",
  /** And nothing when nobody had begun to change anything. */
  LEFT_QUIET: "disk-rest.no-note-of-a-page-that-is-left",
} as const
export const RestMoment = {
  /** The disk Worker looked while a program was in the middle of a change. */
  MIDDLE: "disk-rest.looks-in-the-middle-of-a-change",
  /** That program ended with the lock, and the page took back what it had half done, before the disk Worker had its answer. */
  TAKEN_BACK: "disk-rest.its-change-is-taken-back",
  /** Nothing lasting was changed, and the disk Worker was woken all the same. */
  NAMELESS: "disk-rest.woken-for-a-file-without-a-name",
  NOTED: "disk-rest.noted",
  /** A program asks for a save, which wakes it too. */
  ASKED: "disk-rest.asked-to-save",
  IN_LINE: "disk-rest.changed-while-it-is-in-line",
  LEFT: "disk-rest.left-with-a-note",
  /** A name goes away while a page that is left looks through the files. */
  REMOVED: "disk-rest.name-goes-while-a-page-is-left",
} as const
/** Only the scripted orders require the page to read the directory before the removal and the link count after it. */
export const READ_ACROSS_REMOVAL = "disk-rest.read-across-removal"
