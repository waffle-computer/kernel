import { afterEach, beforeEach, expect, jest, test } from "bun:test"
import { forwarded, notificationGuest } from "./fixtures/notification-guest.js"
import {
  createNotificationBridge,
  holdNotificationRelay,
  leavingNotificationRelay,
  RELAY_ANSWER_MS,
  RELAY_RESUME_MS,
} from "../browser/notification-relay.js"
import {
  onAbandonedTest,
  realGlobalWorker,
  swapGlobalWorker,
  useGlobalWorkerRestore,
} from "./helpers/test-worker.js"

useGlobalWorkerRestore(afterEach)
const relayUrl = new URL("../browser/notification-worker.ts", import.meta.url).href
/** Never answers a drop. */
const stalledUrl = new URL("./fixtures/notification-stalled-worker.ts", import.meta.url).href

let constructed: string[] = []
let terminated: string[] = []
let liveWorkers: Worker[] = []
let refusal: Error | undefined

/** Ends the Worker without the page asking for it, and without an `error` event. */
const exitAlone = (worker: Worker) =>
  void Reflect.apply(realGlobalWorker.prototype.terminate, worker, [])

beforeEach(() => {
  refusal = undefined
  constructed = []
  terminated = []
  liveWorkers = []
  swapGlobalWorker(
    class extends realGlobalWorker {
      private readonly url: string
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options)
        this.url = String(url)
        constructed.push(this.url)
        liveWorkers.push(this)
      }
      override terminate(): void {
        if (refusal) throw refusal
        terminated.push(this.url)
        const index = liveWorkers.indexOf(this)
        if (index !== -1) liveWorkers.splice(index, 1)
        super.terminate()
      }
    },
  )
  onAbandonedTest(() => {
    for (const worker of liveWorkers.splice(0)) exitAlone(worker)
  })
})

// A stopped relay keeps its Worker slot for a moment, which the next test must not see.
afterEach(async () => {
  for (const url of [relayUrl, stalledUrl]) await leavingNotificationRelay(url)
})

const guest = () => notificationGuest(relayUrl)

const relays = () => constructed.filter((url) => url === relayUrl)

test("bridges on one page share one relay Worker, which stops with the last bridge", async () => {
  const guests = [await guest(), await guest(), await guest()]
  try {
    // Blocking waiters start inside the relay Worker; the page constructs only the relay.
    expect(relays()).toHaveLength(1)
    for (const each of guests) expect(await forwarded(each)).toBe(true)
    expect(relays()).toHaveLength(1)

    // Dropping one connection leaves the others forwarding.
    const before = Atomics.load(guests[0]!.bridge.connection.state, 0)
    await guests[0]!.bridge.dispose()
    expect(Atomics.load(guests[0]!.bridge.connection.state, 1)).toBe(1)
    expect(terminated).not.toContain(constructed[0])
    Atomics.add(guests[0]!.word, 0, 1)
    Atomics.notify(guests[0]!.word, 0)
    expect(await forwarded(guests[1]!)).toBe(true)
    expect(Atomics.load(guests[0]!.bridge.connection.state, 0)).toBe(before + 1)

    await guests[1]!.bridge.dispose()
    await guests[2]!.bridge.dispose()
    expect(terminated.filter((url) => url === relayUrl)).toHaveLength(1)

    // A later guest starts a fresh relay.
    const later = await guest()
    expect(relays()).toHaveLength(2)
    expect(await forwarded(later)).toBe(true)
    await later.bridge.dispose()
  } finally {
    for (const each of guests) await each.bridge.dispose()
  }
})

/** Resolves "settled" or "pending" after `ms`, without hanging the test on a lost settlement. */
function within(promise: Promise<unknown>, ms: number): Promise<string> {
  return Promise.race([
    promise.then(
      () => "settled",
      () => "rejected",
    ),
    new Promise<string>((resolve) => setTimeout(() => resolve("pending"), ms)),
  ])
}

const malformed: [string, unknown][] = [
  ["null", null],
  ["an unknown type", { type: "bogus" }],
  ["a park with no values", { type: "park", id: 1, values: [] }],
  ["a park without an id", { type: "park", values: [0] }],
  ["a park with a fractional value", { type: "park", id: 1, values: [0.5] }],
  // A hole is not a value; Array.every() would skip it.
  ["a sparse park", { type: "park", id: 1, values: Object.assign([] as number[], { length: 1 }) }],
  ["a second arm", { type: "arm", words: [] }],
]

for (const [name, message] of malformed)
  test(`${name} fails only that guest's connection, while another guest stays parked`, async () => {
    const healthy = await guest()
    const broken = await guest()
    try {
      // The healthy guest is blocked on its park while the other connection fails.
      const state = healthy.bridge.connection.state
      const sequence = Atomics.load(state, 0)
      healthy.park()
      broken.bridge.connection.port.postMessage(message)
      expect(await within(broken.bridge.closed, 1000)).toBe("settled")
      expect(Atomics.load(broken.bridge.connection.state, 1)).toBe(1)
      expect(broken.replies.at(-1)).toMatchObject({ type: "error" })
      expect(Atomics.load(state, 1)).toBe(0)
      Atomics.add(healthy.word, 0, 1)
      Atomics.notify(healthy.word, 0)
      const waiting = Atomics.waitAsync(state, 0, sequence, 1000)
      expect(waiting.async ? await waiting.value : waiting.value).not.toBe("timed-out")
    } finally {
      await broken.bridge.dispose()
      await healthy.bridge.dispose()
    }
  })

test("a held relay outlives its last bridge, serves the next one, and stops with the last user", async () => {
  const old = await guest()
  const release = holdNotificationRelay(relayUrl)!
  await old.bridge.dispose()
  expect(terminated).toEqual([])
  const next = await guest()
  try {
    expect(relays()).toHaveLength(1)
    expect(await forwarded(next)).toBe(true)
    await release()
    expect(terminated).toEqual([])
  } finally {
    await next.bridge.dispose()
  }
  expect(terminated).toEqual([relayUrl])
})

test("holding a relay never starts one, so it takes no Worker slot", async () => {
  expect(holdNotificationRelay(relayUrl)).toBeUndefined()
  const only = await guest()
  const release = holdNotificationRelay(relayUrl)!
  await only.bridge.dispose()
  expect(terminated).toEqual([])
  await release()
  await release()
  expect(terminated).toEqual([relayUrl])
  expect(holdNotificationRelay(relayUrl)).toBeUndefined()
  expect(relays()).toHaveLength(1)
})

test("a held relay that fails stops and settles the bridges it still owes an answer", async () => {
  const bridge = createNotificationBridge(stalledUrl)
  const release = holdNotificationRelay(stalledUrl)!
  const closed = bridge.dispose()
  expect(await within(closed, 50)).toBe("pending")
  liveWorkers[0]!.onerror!(new ErrorEvent("error"))
  expect(await within(closed, 1000)).toBe("settled")
  expect(terminated).toEqual([stalledUrl])
  // The hold's late end must not touch the relay that replaced it.
  const next = createNotificationBridge(stalledUrl)
  await release()
  expect(terminated).toEqual([stalledUrl])
  await next.dispose()
  expect(terminated).toEqual([stalledUrl, stalledUrl])
})

for (const [when, dropFirst] of [
  ["before it answers a drop", true],
  ["before a drop is posted", false],
] as const)
  test(`a relay that exits on its own ${when} settles every user and is replaced`, async () => {
    const leaver = createNotificationBridge(stalledUrl)
    const other = createNotificationBridge(stalledUrl)
    const release = holdNotificationRelay(stalledUrl)!
    if (dropFirst) void leaver.dispose()
    exitAlone(liveWorkers[0]!)
    if (!dropFirst) expect(await leaver.relayStopped).toBe(true)
    expect(await within(leaver.dispose(), 1000)).toBe("settled")
    expect(await within(other.closed, 1000)).toBe("settled")
    expect(Atomics.load(other.connection.state, 1)).toBe(1)
    // Its slot is free, so nothing is left to stop or to wait for.
    expect(terminated).toEqual([])
    expect(leavingNotificationRelay(stalledUrl)).toBeUndefined()
    await release()
    const next = createNotificationBridge(stalledUrl)
    expect(constructed).toEqual([stalledUrl, stalledUrl])
    await next.dispose()
  })

test("a relay that never answers a drop is replaced after the limit", async () => {
  jest.useFakeTimers()
  try {
    const leaver = createNotificationBridge(stalledUrl)
    const other = createNotificationBridge(stalledUrl)
    const closed = leaver.dispose()
    // Every timer of a page that was suspended is overdue at once. The relay still gets a moment.
    jest.advanceTimersByTime(RELAY_ANSWER_MS)
    jest.advanceTimersByTime(RELAY_RESUME_MS - 1)
    expect(terminated).toEqual([])
    jest.advanceTimersByTime(1)
    expect(terminated).toEqual([stalledUrl])
    await closed
    await other.closed
  } finally {
    jest.useRealTimers()
  }
})

test("a relay that answers its drops outlives the limit", async () => {
  const leaver = await guest()
  const other = await guest()
  jest.useFakeTimers()
  try {
    const closed = leaver.bridge.dispose()
    await closed
    jest.advanceTimersByTime(RELAY_ANSWER_MS + RELAY_RESUME_MS)
    expect(terminated).toEqual([])
  } finally {
    jest.useRealTimers()
  }
  expect(await forwarded(other)).toBe(true)
  await other.bridge.dispose()
})

test("a failed relay is leaving until its Worker exits", async () => {
  const bridge = createNotificationBridge(stalledUrl)
  const release = holdNotificationRelay(stalledUrl)!
  expect(leavingNotificationRelay(stalledUrl)).toBeUndefined()
  liveWorkers[0]!.onerror!(new ErrorEvent("error"))
  await leavingNotificationRelay(stalledUrl)!
  expect(await bridge.relayStopped).toBe(true)
  expect(leavingNotificationRelay(stalledUrl)).toBeUndefined()
  await release()
})

test("a refused stop reaches the bridge that still waits for its drop, and no hold", async () => {
  const bridge = createNotificationBridge(stalledUrl)
  const release = holdNotificationRelay(stalledUrl)!
  const closed = bridge.dispose()
  refusal = new Error("the browser refused to stop the relay")
  await release()
  expect(await closed.catch((error: unknown) => error)).toBe(refusal)
  exitAlone(liveWorkers[0]!)
})

test("a refused stop reaches one hold when no bridge waits", async () => {
  const { bridge } = await guest()
  const first = holdNotificationRelay(relayUrl)!
  const second = holdNotificationRelay(relayUrl)!
  await bridge.dispose()
  refusal = new Error("the browser refused to stop the relay")
  await first()
  expect(await second().catch((error: unknown) => error)).toBe(refusal)
  // The Worker cannot be waited for, and nobody is told twice.
  expect(await bridge.relayStopped).toBe(false)
  expect(leavingNotificationRelay(relayUrl)).toBeUndefined()
  await first()
  await second()
  exitAlone(liveWorkers[0]!)
})

test("termination of the last connection settles earlier unacknowledged drops with its result", async () => {
  // This relay never acknowledges drops, so the first removal waits on termination.
  const stalled = stalledUrl
  const gate = Promise.withResolvers<void>()
  const Patched = globalThis.Worker
  const restoreNested = swapGlobalWorker(
    class extends Patched {
      override terminate(): void {
        super.terminate()
        return gate.promise as unknown as void
      }
    },
  )
  const disarmGate = onAbandonedTest(() => gate.resolve())
  const first = createNotificationBridge(stalled)
  const last = createNotificationBridge(stalled)
  const failure = new Error("relay termination failed")
  try {
    const firstClosed = first.dispose()
    expect(await within(firstClosed, 50)).toBe("pending")
    const lastClosed = last.dispose()
    // Shutdown supersedes the acknowledgment, but only once termination itself settles.
    expect(await within(firstClosed, 50)).toBe("pending")
    const outcomes = Promise.allSettled([firstClosed, lastClosed])
    gate.reject(failure)
    expect(await outcomes).toEqual([
      { status: "rejected", reason: failure },
      { status: "rejected", reason: failure },
    ])
  } finally {
    gate.resolve()
    restoreNested()
    disarmGate()
  }
})

test("an unparked guest starts no blocking waiters while its word changes", async () => {
  const quiet = await guest()
  try {
    const sequence = Atomics.load(quiet.bridge.connection.state, 0)
    for (let round = 0; round < 1000; round++) {
      Atomics.add(quiet.word, 0, 1)
      Atomics.notify(quiet.word, 0)
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(relays()).toHaveLength(1)
    expect(Atomics.load(quiet.bridge.connection.state, 0)).toBe(sequence)
  } finally {
    await quiet.bridge.dispose()
  }
})
