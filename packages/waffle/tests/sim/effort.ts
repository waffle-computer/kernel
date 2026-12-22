/** Set by `bun run test:sim:full`. Without it the tests run the short sample that CI does. */
export const isFull = process.env.WAFFLE_SIM_FULL === "1"
