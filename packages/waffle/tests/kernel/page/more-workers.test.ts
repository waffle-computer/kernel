/** What a system says to its programs about Workers that may still come. Real tables, and Workers that the test speaks for. */
import { demandWorker, roomForWorkers, setSpare } from "../worker-jobs.ts"
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test"
import { System } from "../../../kernel/page/system.ts"
import { HOME } from "../../../kernel/tables/layout.ts"
import { PlayedLocks, PlayedWorker, playNoPrograms } from "./played.ts"
import { chosenCore, workerOf } from "./systems.ts"
import { chooseForFile } from "../scene.ts"

await chooseForFile(afterAll)

let restore = (): void => {}
beforeEach(() => {
  restore = playNoPrograms()
})
afterEach(() => restore())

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
    ...chosenCore,
    workers: 2,
    locks: new PlayedLocks(),
    sources: { program },
    onError: (error) => failures.push(error),
  })
  const first = await arrival(1)
  first.onmessage!({ data: { ready: true } })
  const system = await booting
  // The first Worker wants another one beside it.
  const asking = workerOf(system, HOME)
  setSpare(asking, true)
  demandWorker(asking)
  const second = await arrival(2)
  expect(roomForWorkers(system.kernel)).toBe(1)
  second.onerror!({ message: "" })
  while (failures.length === 0) await Bun.sleep(1)
  expect(roomForWorkers(system.kernel)).toBe(0)
  // Nobody asks for a Worker that can't come.
  setSpare(asking, false)
  while (roomForWorkers(system.kernel) === 0) await Bun.sleep(1)
  setSpare(asking, true)
  demandWorker(asking)
  await arrival(3)
  await system.stop()
  expect(workers.map(({ isEnded }) => isEnded)).toEqual([true, true, true])
})
