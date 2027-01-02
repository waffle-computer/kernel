/**
 * The clocks of all agents of a page. `performance.now()` runs at one speed everywhere, but each agent counts from its
 * own beginning. When that was, the browser says with `performance.timeOrigin`, which Chromium and WebKit read from the
 * wall clock for each agent anew. After somebody has set that clock, or the computer has slept, two agents that add the
 * two numbers can be hours apart. So a Worker finds out what the page's sum is, once and before anything runs in it,
 * and counts from there: see `kernel/worker/page-clock.ts`.
 *
 * The functions are kept from before a program runs, because JavaScript in the Worker of a lane may replace any global.
 */
const { timeOrigin } = performance
const date = Date.now

/** Milliseconds since this agent began. */
export const now: () => number = performance.now.bind(performance)

/** When this agent began, on the clock that all share. */
let origin = timeOrigin
/** The same on the wall clock. */
let wallOrigin = timeOrigin
/** When to compare with the wall clock again. */
let nextLook = -Infinity
/** Between two looks a clock costs no more than `now`. */
const LOOK_MS = 10
/** `Date.now` leaves out the rest of a millisecond, and a browser may be wrong by one more. */
const DATE_STEP_MS = 1
const DATE_ERROR_MS = 1

/**
 * At a comparison another Worker's wall clock can trail Date by DATE_ERROR_MS. Between comparisons Date can gain
 * a whole tick from rounding. Leave one more tick for finer clock rounding and the nanoseconds the store adds to
 * order changes in one millisecond. A clock adjustment or a pause between samples can exceed any such allowance.
 */
export const FILE_LAG_MS = DATE_ERROR_MS + 2 * DATE_STEP_MS
/** Whole milliseconds since 1970, on the same coarse clock for every writer. */
export const fileNow = (): number => Date.now() - FILE_LAG_MS

/** What is nearest to `value` and possible. */
const within = (value: number, least: number, most: number): number =>
  Math.min(Math.max(value, least), most)

/**
 * Milliseconds that all agents of a page count alike, to within some microseconds. It never goes back in one agent, and nobody can
 * set it. What programs in different Workers are told goes through `RustCore.told`, so that it never goes back between them either.
 */
export const sharedNow = (): number => origin + now()
/** A moment of the shared clock on `now`. */
export const ofShared = (moment: number): number => moment - origin
/** A moment of `now` on the shared clock. */
export const toShared = (moment: number): number => moment + origin

/** What the shared clock said when this agent began. What the browser says about that may be wrong, so it counts for nothing here. */
export function setShared(began: number): void {
  origin = began
  wallOrigin = began
  nextLook = -Infinity
}

/**
 * The computer's clock was set, or ran on while the computer slept. This one follows it, but not for a difference that
 * can come from the looking.
 */
function lookAtDate(before: number): void {
  const ms = date()
  const after = now()
  nextLook = after + LOOK_MS
  wallOrigin = within(
    wallOrigin,
    ms - DATE_ERROR_MS - after,
    ms + DATE_STEP_MS + DATE_ERROR_MS - before,
  )
}
/** Milliseconds since 1970. */
export function wallNow(): number {
  const moment = now()
  if (moment >= nextLook) lookAtDate(moment)
  return wallOrigin + moment
}
/** A moment of the wall clock on `now`, as far as anybody can know it today. */
export function ofWall(moment: number): number {
  const local = now()
  if (local >= nextLook) lookAtDate(local)
  return moment - wallOrigin
}
