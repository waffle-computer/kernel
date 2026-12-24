/** A start that is given up in the middle, with real tables. The disk Worker, the program Workers and the browser's locks are played. */
import { afterEach, beforeEach, expect, test } from "bun:test"
import { Head, PAGE, SharedStore } from "../core.ts"
import { System } from "../../../kernel/page/system.ts"
import { lifeLock } from "../../../store/disk/disk-watch.ts"
import { swapGlobalWorker, useGlobalWorkerRestore } from "../../helpers/test-worker.ts"
import { PlayedLocks, PlayedWorker, playNoPrograms } from "./played.ts"

/** Those that the page has started for programs. */
const workers: PlayedWorker[] = []
class StartedWorker extends PlayedWorker {
  constructor() {
    super()
    workers.push(this)
  }
}
useGlobalWorkerRestore(afterEach)
let restore = (): void => {}
beforeEach(() => {
  workers.length = 0
  restore = playNoPrograms()
  swapGlobalWorker(StartedWorker)
})
afterEach(() => restore())

/** So long nothing happens by itself. */
const QUIET_MS = 20
/** Longer than a system waits for a lock that nobody gives back. */
const PATIENT_MS = 15_000
const STUCK = 99
/** Of the files. One that has them all needs a disk Worker. */
const PAGES = 512
const ENDED = "the disk Worker has ended"

/** A start that waits for its first program Worker, which says nothing. */
async function waitingStart(warm?: number) {
  const locks = new PlayedLocks()
  const life = Promise.withResolvers<void>()
  let words: Int32Array = new Int32Array()
  const booting = System.boot({
    volume: "one",
    warm,
    locks,
    startDisk: async (setup) => {
      SharedStore.format(setup.memory, setup.at, false)
      words = new Int32Array(setup.memory, setup.at.base * Int32Array.BYTES_PER_ELEMENT)
      void locks.request(lifeLock(setup.life), {}, () => life.promise)
      return new PlayedWorker() as unknown as Worker
    },
  })
  const answer = booting.then(
    () => "started",
    (error: Error) => error.message,
  )
  while (workers.length === 0) await Bun.sleep(1)
  expect(await Promise.race([answer, Bun.sleep(QUIET_MS)])).toBeUndefined()
  return { answer, words, endDisk: life.resolve }
}

test("a start whose first Worker never speaks ends with its disk Worker, and nothing of it is left", async () => {
  const { answer, endDisk } = await waitingStart()
  endDisk()
  expect(await answer).toBe(ENDED)
  expect(workers.map(({ isEnded }) => isEnded)).toEqual([true])
})

test("a system that was given up in its start starts no other Worker", async () => {
  const { answer, endDisk } = await waitingStart(2)
  endDisk()
  expect(await answer).toBe(ENDED)
  // Its word was on the way when it was ended.
  workers[0]!.onmessage!({ data: { ready: true } })
  await Bun.sleep(QUIET_MS)
  expect(workers).toHaveLength(1)
})

test(
  "a start ends with its disk Worker also when another Worker was ended while it had the lock",
  async () => {
    const { answer, words, endDisk } = await waitingStart()
    Atomics.store(words, Head.LOCK, STUCK)
    endDisk()
    expect(await answer).toBe(ENDED)
    expect(workers.map(({ isEnded }) => isEnded)).toEqual([true])
  },
  PATIENT_MS,
)

test("a page without a volume that is given up while its disk Worker starts makes no other one", async () => {
  const locks = new PlayedLocks()
  const booting = System.boot({ locks, pages: PAGES })
  while (workers.length === 0) await Bun.sleep(1)
  workers[0]!.onmessage!({ data: { ready: true } })
  const system = await booting
  system.files.putNow("/large", new Uint8Array((PAGES / 2) * PAGE))
  while (workers.length === 1) await Bun.sleep(1)
  const stopped = system.stop()
  await Bun.sleep(QUIET_MS)
  // It says so because the lock of the page is free.
  workers[1]!.onmessage!({ data: { otherLocks: true } })
  await stopped
  await Bun.sleep(QUIET_MS)
  expect(workers.map(({ isEnded }) => isEnded)).toEqual([true, true])
})

test("a Worker that asks for the tool for `fork` while it is being ended starts no download", async () => {
  const told: unknown[] = []
  const locks = new PlayedLocks()
  const booting = System.boot({ locks, onError: (error) => told.push(error) })
  while (workers.length === 0) await Bun.sleep(1)
  const [first] = workers
  first!.onmessage!({ data: { ready: true } })
  const system = await booting
  const burial = system.kill(0)
  expect(first!.isEnded).toBe(false)
  first!.onmessage!({ data: { forkTool: 1 } })
  await burial
  await Bun.sleep(QUIET_MS)
  // This site has no such file, so a download would have failed by now.
  expect(told).toEqual([])
  await system.stop()
})
