/**
 * What is known to be wrong in the volume and not repaired yet. A search goes on past one of these only where everything
 * is exactly as it says here, and reaches it as a rare state then. Whoever repairs one takes it out.
 */
export const Known = {
  /**
   * Of a new volume's very first root record only a part has arrived, and nothing else that would say what the file is. So it
   * does not open any more, with "this file is not a volume". No `fsync` had been answered, so nothing that was saved is lost.
   */
  FIRST_RECORD_CUT: "known.first-record-cut",
  /**
   * The same on a disk that loses its last flushes, even after they have returned. The first flushes of a new volume are gone,
   * with every whole root record, and a piece of a torn one is left, or one in each place. An `fsync` may have been answered,
   * but this disk had kept nothing of it for certain. Without those pieces the volume opens and is empty.
   */
  FIRST_FLUSHES_LOST: "known.first-flushes-lost",
  /**
   * A commit of more than 1 MiB of log fills a whole segment. If its flush is missing, a mount does not find the ones after it
   * and says nothing. Once the same is saved again, the next mount finds them and says that something is missing, though
   * nothing is.
   */
  BIG_COMMIT_MESSAGE: "known.big-commit-message",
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
