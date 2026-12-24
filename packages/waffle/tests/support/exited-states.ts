/**
 * States in `/proc/<pid>/stat` of a process that has ended: `Z` until its parent collects it, and `X` for the moment in
 * which that happens.
 */
export const EXITED_STATES: ReadonlySet<string | undefined> = new Set(["Z", "X"])
