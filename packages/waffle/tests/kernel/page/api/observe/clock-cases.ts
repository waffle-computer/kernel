/** What programs with threads read on a clock that each Worker counts by itself. */
import { type PageCase, textOf } from "../case.ts"

const TURNS = 200_000

export const clockCases: readonly PageCase[] = [2, 4].map((threads) => ({
  name: `${threads} threads hand on a reading of the clock, and none reads a smaller one after that`,
  right: [0, `${TURNS} readings, 0 smaller than the one before, by 0 ns at most\n`],
  async got({ runtime }) {
    const { exit, stdout } = await runtime.run("/usr/bin/clock-threads", [
      String(threads),
      String(TURNS),
    ])
    return [exit?.status, textOf(stdout.bytes)]
  },
}))
