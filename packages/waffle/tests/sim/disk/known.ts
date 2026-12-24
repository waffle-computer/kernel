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
} as const

const NAMES: readonly string[] = Object.values(Known)
/** A run can meet one of these, or a rare state that only another suite asks for. */
export const isKnown = (state: string): boolean => NAMES.includes(state)
