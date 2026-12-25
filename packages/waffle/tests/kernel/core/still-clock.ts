/**
 * The clock that all agents of a page share, in the hands of a test. `store/clock.ts` keeps the browser's function from when
 * it was loaded, so this has to be the first import of a test, and it imports nothing.
 */
const { timeOrigin } = performance
/** How long the test really takes, in milliseconds. */
export const realNow = performance.now.bind(performance)
/** What the clock says, in milliseconds. */
export const still = { now: (): number => timeOrigin + realNow() }
performance.now = () => still.now() - timeOrigin
