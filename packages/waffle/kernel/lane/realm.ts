/**
 * What the program's end of a lane needs from the browser, kept from before the program runs. JavaScript may replace any
 * global. Bun does: its `performance.now` asks its module for the time, which asks the lane.
 */
const { timeOrigin } = performance
export const now: () => number = performance.now.bind(performance)
/** Milliseconds since 1970. */
export const wallTime = (): number => timeOrigin + now()
export const fillRandom: <T extends ArrayBufferView>(array: T) => T = crypto.getRandomValues.bind(
  crypto,
) as never
export const report: (text: string) => void = console.error.bind(console)
