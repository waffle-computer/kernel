/** The clocks that a program can name, and what they say. */
import { ofShared, ofWall, sharedNow, wallNow } from "../../store/clock.ts"

export enum Clock {
  REALTIME = 0,
  MONOTONIC = 1,
  PROCESS_CPU = 2,
  THREAD_CPU = 3,
}
/** Milliseconds of the first two. */
export const timeOf = (clock: number): number =>
  clock === (Clock.REALTIME as number) ? wallNow() : sharedNow()
/** When one of them says `ms`, as a deadline. */
export const deadlineAt = (clock: number, ms: number): number =>
  clock === (Clock.REALTIME as number) ? ofWall(ms) : ofShared(ms)
