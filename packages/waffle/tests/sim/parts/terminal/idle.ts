/** How late somebody goes on who has to be told of something. Whoever is told goes on at once, and only others may have a turn before. */
import { MICROSECONDS } from "../../lock/watch.ts"
import type { Note } from "../../threads.ts"

/** For so long all actors had been asleep by then. Every access of a run takes a microsecond. */
export const idleAt = ({ at, step }: Pick<Note, "at" | "step">): number => at - step
/** The page also looks by itself, after four milliseconds at the earliest. */
export const SOON = 2 * MICROSECONDS
