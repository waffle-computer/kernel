/** What a system says to its programs about Workers that may still come. Real tables, and Workers that the test speaks for. */
import { WorkerJobs } from "../worker-jobs.ts"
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
  const jobs = new WorkerJobs(workerOf(system, HOME))
  const page = new WorkerJobs(system.kernel)
  jobs.setSpare(true)
  jobs.demandWorker()
  const second = await arrival(2)
  expect(page.room).toBe(1)
  second.onerror!({ message: "" })
  while (failures.length === 0) await Bun.sleep(1)
  expect(page.room).toBe(0)
  // Nobody asks for a Worker that can't come.
  jobs.setSpare(false)
  while (page.room === 0) await Bun.sleep(1)
  jobs.setSpare(true)
  jobs.demandWorker()
  await arrival(3)
  await system.stop()
  expect(workers.map(({ isEnded }) => isEnded)).toEqual([true, true, true])
})
