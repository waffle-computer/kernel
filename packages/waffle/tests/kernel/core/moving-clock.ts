/**
 * A clock that a test sets, or that goes on with each look at it. `store/clock.ts` keeps `performance.now` as it is when it is loaded, so a script imports
 * this before all else.
 */
const now = performance.now.bind(performance)
let look = now
performance.now = () => look()

/** From now on the clock says what `read` says, or what it is when nobody gives one. */
export const readClock = (read = now): void => void (look = read)

/** While `act` runs, `stepMs` go by with each look at the clock, and nothing in between. */
export function everyLook(stepMs: number, act: () => void): void {
  let at = now()
  look = () => (at += stepMs)
  try {
    act()
  } finally {
    look = now
  }
}
