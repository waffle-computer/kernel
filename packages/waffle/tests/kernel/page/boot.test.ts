/** A start that is given up in the middle, with real tables. The disk Worker, the program Workers and the browser's locks are played. */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { Head, kernelLayout, newMemory, SharedStore } from "../core.ts"
import { makeBell } from "../../../kernel/lane/layout.ts"
import { makeAdapted } from "../../../kernel/late/adapted.ts"
import { makeVouched } from "../../../kernel/late/vouched.ts"
import { CountedMemory } from "../../../kernel/page/counted-memory.ts"
import { System } from "../../../kernel/page/system.ts"
import { bytes, declareSharedMemoryPlatform } from "../../../memory/platform.ts"
import { SharedMemoryAdmissionError, SharedMemoryLedger } from "../../../memory/reservations.ts"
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

const DASH = { id: "dash", path: "/usr/bin/dash", aliases: [] }
const DASH_BYTES = 5000
const until = async (isTrue: () => boolean): Promise<void> => {
  while (!isTrue()) await Bun.sleep(1)
}
/** Memory for the tables, and `more` bytes for the programs. */
function memoryFor(more: number) {
  const shared = [newMemory(kernelLayout()), makeVouched(), makeAdapted(), makeBell()]
  const tables = shared.reduce((sum, { byteLength }) => sum + byteLength, 0)
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(tables + more),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
  })
  const ledger = new SharedMemoryLedger(platform)
  const reserved = (): number => ledger.snapshot().reservedBytes
  return { counted: () => new CountedMemory(ledger.openRuntime(platform)), reserved }
}
test("a start without memory for its programs gives back what it had for the tables, so the next one is refused for the same", async () => {
  const fetches = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (url: unknown) =>
        String(url).endsWith("manifest.json")
          ? Response.json({ programs: [DASH] })
          : new Response(new Uint8Array(DASH_BYTES)),
      { preconnect: () => {} },
    ),
  )
  const { counted, reserved } = memoryFor(DASH_BYTES - 1)
  const starting = (): Promise<unknown> =>
    System.boot({ locks: new PlayedLocks(), counted: counted() }).catch((error: unknown) => error)
  for (let start = 0; start < 2; start++) {
    expect(await starting()).toBeInstanceOf(SharedMemoryAdmissionError)
    // Not much later: what nobody knows any more is given back too, whenever the engine finds it.
    await Bun.sleep(QUIET_MS)
    expect(reserved()).toBe(0)
  }
  fetches.mockRestore()
})
test("a start that ends before the browser gave the page its lock leaves none", async () => {
  const slowMs = 5
  const locks = new PlayedLocks(slowMs)
  const { counted, reserved } = memoryFor(0)
  const stop = new AbortController()
  const booting = System.boot({ locks, counted: counted(), signal: stop.signal }).catch(String)
  await until(() => reserved() > 0)
  stop.abort("not now")
  expect(await booting).toBe("not now")
  await until(() => reserved() === 0)
  await Bun.sleep(4 * slowMs)
  expect(Array.from(locks.held)).toEqual([])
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
