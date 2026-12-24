import { expect, test } from "bun:test"
import { Rounds } from "./rounds.ts"

const TURN_MS = 0.0005
const PAUSE_MS = 12
const TICK_MS = 0.1

test.each([0, 1, 3])(
  "a pause of the machine in try %i doesn't spoil the rounds after it",
  async (paused) => {
    let [now, tries] = [0, 0]
    const run = (turns: number): number => {
      now += turns * TURN_MS
      if (tries === paused) now += PAUSE_MS
      tries++
      return 0
    }
    const rounds = new Rounds("a call", run, () => Math.floor(now / TICK_MS) * TICK_MS)
    for (let round = 0; round < 5; round++) await rounds.next()
    expect(rounds.fastest / TURN_MS).toBeCloseTo(1, 1)
  },
)
test("what takes no time is a mistake", async () => {
  const rounds = new Rounds("nothing", () => 0)
  await expect(rounds.next()).rejects.toThrow("nothing: it takes no time")
})
test("a call that goes wrong is one too", async () => {
  const rounds = new Rounds("a call", () => 8)
  await expect(rounds.next()).rejects.toThrow("a call: 8")
})
