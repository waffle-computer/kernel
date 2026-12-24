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
   * with every whole root record, and a piece of a torn one is left. An `fsync` may have been answered, but this disk had
   * kept nothing of it for certain. Without that piece the volume opens and is empty.
   */
  FIRST_FLUSHES_LOST: "known.first-flushes-lost",
  /**
   * A commit of more than 1 MiB of log fills a whole segment. If its flush is missing, a mount does not find the ones after it
   * and says nothing. Once the same is saved again, the next mount finds them and says that something is missing, though
   * nothing is.
   */
  BIG_COMMIT_MESSAGE: "known.big-commit-message",
  /**
   * What a rescue shows of the commits after two gaps. The top directory is as the newest of them says, which was made on an
   * older state than the ones before, so it can have fewer names than they gave it. `lost+found` then gets the cookie of one
   * of those names, and that file is not shown at all. On the disk it is whole.
   */
  RESCUED_NAME_TAKEN: "known.rescued-name-taken",
} as const

const NAMES: readonly string[] = Object.values(Known)
/** A run can meet one of these, or a rare state that only another suite asks for. */
export const isKnown = (state: string): boolean => NAMES.includes(state)
