/** What a system says to its programs about Workers that may still come. Real tables, and Workers that the test speaks for. */
import { afterEach, beforeEach, expect, type Mock, spyOn, test } from "bun:test"
import { System } from "../../../kernel/page/system.ts"
import { HOME, Kernel } from "../core.ts"
import { PlayedLocks, PlayedWorker } from "./played-browser.ts"

let fetches: Mock<typeof fetch>
beforeEach(() => {
  fetches = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(async () => Response.json({ programs: [] }), { preconnect: () => {} }),
  )
})
afterEach(() => fetches.mockRestore())

test("after a start that failed, programs hear when they can ask for a Worker again", async () => {
  const workers: PlayedWorker[] = []
  const failures: unknown[] = []
  const program = (): Worker => {
    const worker = new PlayedWorker()
    workers.push(worker)
    return worker as unknown as Worker
  }
  const arrival = async (count: number): Promise<PlayedWorker> => {
    while (workers.length < count) await Bun.sleep(1)
    return workers[count - 1]!
  }
  const booting = System.boot({
    workers: 2,
    locks: new PlayedLocks(),
    sources: { program },
    onError: (error) => failures.push(error),
  })
  const first = await arrival(1)
  first.onmessage!({ data: { ready: true } })
  const system = await booting
  // The first Worker wants another one beside it.
  const asking = new Kernel(system.memory, system.at, HOME)
  asking.needsSpare = true
  asking.demandWorker()
  const second = await arrival(2)
  expect(system.kernel.room).toBe(1)
  second.onerror!({ message: "" })
  while (failures.length === 0) await Bun.sleep(1)
  expect(system.kernel.room).toBe(0)
  // Nobody asks for a Worker that can't come.
  asking.needsSpare = false
  while (system.kernel.room === 0) await Bun.sleep(1)
  asking.needsSpare = true
  asking.demandWorker()
  await arrival(3)
  await system.stop()
  expect(workers.map(({ isEnded }) => isEnded)).toEqual([true, true, true])
})
