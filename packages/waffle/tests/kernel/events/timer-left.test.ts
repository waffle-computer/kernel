import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test"
import { addedTo } from "../../../kernel/core-install.ts"
import { TimerClock } from "../../../kernel/tables/events.ts"
import { makeWorld, newTask, USERS } from "../world.ts"
import { Core } from "../core/builds.ts"
import { chooseForFile } from "../scene.ts"

// This tries objects and calls that only the core in TypeScript has. The file goes with that one.
await chooseForFile(afterAll, Core.TYPESCRIPT)

const PERIOD_MS = 5
/** Each look at the clock comes this much later than the one before, so that a moment can fall between any two. */
const STEP_MS = 1

afterEach(() => mock.restore())

test("a timerfd that goes on always has some time left", () => {
  const world = makeWorld()
  const { kernel } = world
  const { timers } = addedTo(kernel)
  const { slot } = newTask(world, USERS[0]!)
  let now = performance.now()
  spyOn(performance, "now").mockImplementation(() => (now += STEP_MS))
  const file = kernel.file(slot, timers.create(slot, TimerClock.MONOTONIC, true, false))
  const setting = { left: 0, period: 0 }
  timers.settime(file, PERIOD_MS, false, PERIOD_MS, setting)
  for (let look = 0; look < 4 * PERIOD_MS; look++) {
    timers.gettime(file, setting)
    expect(setting.left).toBeGreaterThan(0)
    expect(setting.left).toBeLessThanOrEqual(PERIOD_MS)
  }
})
