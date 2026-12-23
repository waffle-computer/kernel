/** A start that is given up in the middle, with real tables. The disk Worker, the program Workers and the browser's locks are played. */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { Head, SharedStore } from "../core.ts"
import { System } from "../../../kernel/page/system.ts"
import { lifeLock } from "../../../store/disk/disk-watch.ts"
import type { Locks } from "../../../store/disk/web-locks.ts"
import { swapGlobalWorker, useGlobalWorkerRestore } from "../../helpers/test-worker.ts"

/** Whoever asks waits for all who have asked before. */
class PlayedLocks implements Locks {
  private readonly last = new Map<string, Promise<unknown>>()
  async request<T>(
    name: string,
    _: LockOptions,
    use: (lock: Lock | null) => T,
  ): Promise<Awaited<T>> {
    const before = this.last.get(name)
    const mine = Promise.withResolvers<void>()
    this.last.set(name, mine.promise)
    await before
    try {
      return await use({ name, mode: "exclusive" })
    } finally {
      mine.resolve()
    }
  }
}

/** Says nothing, unless a test speaks for it. */
class PlayedWorker extends EventTarget {
  isEnded = false
  onmessage: ((event: Pick<MessageEvent, "data">) => void) | null = null
  postMessage(): void {}
  terminate(): void {
    this.isEnded = true
  }
}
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
  const fetches = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(async () => Response.json({ programs: [] }), { preconnect: () => {} }),
  )
  swapGlobalWorker(StartedWorker)
  restore = () => fetches.mockRestore()
})
afterEach(() => restore())

/** So long nothing happens by itself. */
const QUIET_MS = 20
/** Longer than a system waits for a lock that nobody gives back. */
const PATIENT_MS = 15_000
const STUCK = 99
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
