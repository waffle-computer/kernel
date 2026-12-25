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
} as const

/** In every suite the name of such a fault begins with this. */
const KNOWN = "known."
/** A run can meet one of these, or a rare state that only another suite asks for. */
export const isKnown = (state: string): boolean => state.startsWith(KNOWN)
