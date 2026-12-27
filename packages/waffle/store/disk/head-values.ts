/** What the disk Worker writes into, and reads from, words of the head that hold a state and not a count. */
export const NO_ERROR = 0
export enum Flag {
  DOWN = 0,
  UP = 1,
}
/** What `FAILED` says. Who wants to know whether anything can still be saved asks only whether it is 0. For `IN_DOUBT` see `hasUnsaved`. */
export enum Failed {
  NO = 0,
  YES = 1,
  /**
   * A flush has failed when everything that programs had changed was in a commit, but for what was still on their lists. Nobody can say
   * whether the disk has that commit. Whoever opens the volume next sees it.
   */
  IN_DOUBT = 2,
}
