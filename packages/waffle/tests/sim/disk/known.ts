/**
 * What is known to be wrong in the volume and not repaired yet. A search goes on past one of these only where everything
 * is exactly as it says here, and reaches it as a rare state then. Whoever repairs one takes it out.
 */
export const Known = {
  /**
   * On a disk that loses its last flushes, even after they have returned, a new volume may not open any more. Its first flushes are gone,
   * with every whole root record, and a piece of a torn one is left, or one in each place. An `fsync` may have been answered,
   * but this disk had kept nothing of it for certain. Without those pieces the volume opens and is empty.
   */
  FIRST_FLUSHES_LOST: "known.first-flushes-lost",
  /**
   * The flush of the last commit had returned, and a power cut has taken pages of it on a disk that loses its last flushes. All
   * of them belong to files whose contents are still being brought. Nobody reads such a page, and after a mount all of them
   * are brought again. But the mount says that something is missing, though nothing is.
   */
  PAGES_TO_COME: "known.pages-to-come",
  /**
   * The same with pages of a file that was deleted while a program had it open. After a mount nobody can read it any more, and
   * the volume gives its pages away.
   */
  PAGES_WITHOUT_NAME: "known.pages-without-name",
  /**
   * A start that leaves out a commit gives new files numbers far above the others, and wipes that commit. Only the commits with new files
   * say so afterwards. When a disk that keeps no order loses those and has a later one, the next start finds a gap, leaves out the
   * same numbers, and calls new files like the missing ones. See `forgotten-numbers.ts`.
   */
  NUMBERS_FORGOTTEN: "known.numbers-forgotten",
} as const
