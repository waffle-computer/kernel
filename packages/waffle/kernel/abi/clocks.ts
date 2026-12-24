/** What the clocks say that a program can name. */
import { ofShared, ofWall, sharedNow, wallNow } from "../../store/clock.ts"
import { Clock } from "./wire.ts"

/** Milliseconds of the first two. */
export const timeOf = (clock: number): number =>
  clock === (Clock.REALTIME as number) ? wallNow() : sharedNow()
/** When one of them says `ms`, as a deadline. */
export const deadlineAt = (clock: number, ms: number): number =>
  clock === (Clock.REALTIME as number) ? ofWall(ms) : ofShared(ms)
