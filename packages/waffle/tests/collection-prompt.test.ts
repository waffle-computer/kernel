import { expect, test } from "bun:test"
import { CollectionPrompt, engineCollectionRequest } from "../memory/collection-prompt.js"
import {
  bytes,
  declareSharedMemoryPlatform,
  pages,
  PAGE_BYTES,
  SharedMemoryLedger,
  type SharedMemoryPlatform,
} from "../memory/reservations.js"

const MEMORY_PAGES = 4
const MEMORY_BYTES = MEMORY_PAGES * PAGE_BYTES
/** With a budget of 8 memories, 4 may be uncollected, and a request needs 2 newly uncounted. */
const BUDGET = 8
const bounded = declareSharedMemoryPlatform({
  kind: "bounded",
  budgetBytes: bytes(BUDGET * MEMORY_BYTES),
  counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
})

/** The receipts the ledger takes for one memory: the memory itself and its buffer. */
const RECEIPTS = 2

/**
 * A page that collects only when asked, and then the `collects` oldest memories at most. Later
 * work waits for `turn()`.
 */
function page(platform: SharedMemoryPlatform, options: { collects: number; granted?: boolean }) {
  const receipts: number[] = []
  const later: (() => void)[] = []
  let deliver: (id: number) => void = () => {}
  let requests = 0
  const request = () => {
    requests++
    later.push(() => receipts.splice(0, options.collects * RECEIPTS).forEach(deliver))
    return !options.granted
  }
  const ledger = new SharedMemoryLedger(
    platform,
    undefined,
    (receive) => {
      deliver = receive
      return { register: (_target, id) => void receipts.push(id) }
    },
    undefined,
    new CollectionPrompt(request, (run) => void later.push(run)),
  )
  const runtime = ledger.openRuntime(platform)
  let pid = 0
  const run = async (memories = 1) => {
    const backing = runtime.sharedGuests.create({
      owner: { directory: "collection-prompt", pid: ++pid, generation: 1 },
      initialPages: pages(1),
      actualMaximumPages: pages(memories * MEMORY_PAGES),
      sourceMaximumPages: pages(memories * MEMORY_PAGES),
    })
    await backing.fence({ kind: "no-agent" })
    backing.retire()
  }
  const turn = () => {
    for (const task of later.splice(0)) task()
  }
  return { runtime, run, turn, requests: () => requests }
}

test("a page that keeps starting programs collects before the limit and is never refused", async () => {
  const { runtime, run, turn, requests } = page(bounded, { collects: Infinity })
  let most = 0
  for (let count = 0; count < 100; count++) {
    await run()
    most = Math.max(most, runtime.snapshot().uncollectedBytes)
    turn()
  }
  expect(most).toBeLessThan((BUDGET / 2) * MEMORY_BYTES)
  // One request for each 8 memories the budget holds and 2 or 3 uncounted beyond it.
  expect(requests()).toBeGreaterThan(1)
  expect(requests()).toBeLessThanOrEqual(100 / (BUDGET + 2))
})

test("the request runs after the start that needed it", async () => {
  const { run, turn, requests } = page(bounded, { collects: Infinity })
  for (let count = 0; count < BUDGET + 2; count++) await run()
  expect(requests()).toBe(0)
  turn()
  expect(requests()).toBe(1)
})

test("a page whose requests free only a little keeps asking, and later starts get room", async () => {
  // A request needs 2 newly uncounted memories but frees 1, so uncollected ones pile up to 3. Only
  // 1 more then fits below the limit of 4, and the second that a request needs never comes.
  const { run, turn, requests } = page(bounded, { collects: 1 })
  let refusedInARow = 0
  for (let count = 0; count < 100; count++) {
    const started = await run().then(
      () => true,
      () => false,
    )
    turn()
    turn()
    refusedInARow = started ? 0 : refusedInARow + 1
    expect(refusedInARow).toBeLessThanOrEqual(1)
  }
  expect(requests()).toBeGreaterThan(1)
})

test("a refusal asks only if collecting would make the charge fit", async () => {
  const { run, turn, requests } = page(bounded, { collects: Infinity })
  await run(BUDGET)
  await expect(run(BUDGET + 1)).rejects.toThrow()
  turn()
  expect(requests()).toBe(0)
  // This memory alone is above the limit, so only a collection can make room.
  await expect(run()).rejects.toThrow()
  turn()
  turn()
  expect(requests()).toBe(1)
  await run()
})

test("a request that frees nothing is not repeated", async () => {
  const { run, turn, requests } = page(bounded, { collects: 0 })
  for (let count = 0; count < 100; count++) {
    await run().catch(() => {})
    turn()
  }
  expect(requests()).toBe(1)
})

test("an engine that grants the request is never asked again", async () => {
  const { run, turn, requests } = page(bounded, { collects: Infinity, granted: true })
  for (let count = 0; count < 100; count++) {
    await run().catch(() => {})
    turn()
  }
  expect(requests()).toBe(1)
})

test("a page without a budget never asks", async () => {
  const unbounded = declareSharedMemoryPlatform({ kind: "unbounded" })
  const { run, turn, requests } = page(unbounded, { collects: Infinity })
  for (let count = 0; count < 100; count++) {
    await run()
    turn()
  }
  expect(requests()).toBe(0)
})

test("an engine other than Chromium has no request", () => {
  expect(engineCollectionRequest()).toBeUndefined()
})
