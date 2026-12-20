import { afterEach, expect, test } from "bun:test"
import { WatchBatchKind } from "../core/watch-batch-kind.js"
import { VfsEngine } from "../vfs/engine.js"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import { DriverKind, ROOT_CALLER } from "../vfs/types.js"
import {
  HOST_WATCH_BURST_WINDOW_MS,
  HOST_WATCH_MAX_BYTES,
  HOST_WATCH_MAX_EVENTS,
  HostWatchBatcher,
  HostWatches,
  type HostWatchClock,
} from "../vfs/worker/host/host-watches.js"
import type { HostWatchNotification, KernelWorkerNotification } from "../vfs/worker/protocol.js"

interface ScheduledWatchTimer {
  readonly id: number
  readonly fireAt: number
  readonly fire: () => void
  cancelled: boolean
  fired: boolean
}

class ControlledWatchClock implements HostWatchClock {
  private currentMs = 0
  private nextTimerId = 1
  private readonly timers: ScheduledWatchTimer[] = []
  private readonly microtasks: Array<() => void> = []
  readonly scheduledDelays: number[] = []
  cancelledTimerCount = 0

  constructor(private readonly autoMicrotask = false) {}

  now(): number {
    return this.currentMs
  }

  setNow(targetMs: number): void {
    this.currentMs = targetMs
  }

  after(delayMs: number, fire: () => void): () => void {
    this.scheduledDelays.push(delayMs)
    const entry: ScheduledWatchTimer = {
      id: this.nextTimerId++,
      fireAt: this.currentMs + delayMs,
      fire,
      cancelled: false,
      fired: false,
    }
    this.timers.push(entry)
    return () => {
      if (entry.cancelled || entry.fired) return
      entry.cancelled = true
      this.cancelledTimerCount++
    }
  }

  microtask(fire: () => void): void {
    if (this.autoMicrotask) {
      queueMicrotask(fire)
      return
    }
    this.microtasks.push(fire)
  }

  get pendingTimerCount(): number {
    let count = 0
    for (const timer of this.timers) {
      if (!timer.cancelled && !timer.fired) count++
    }
    return count
  }

  get pendingMicrotaskCount(): number {
    return this.microtasks.length
  }

  flushMicrotasks(): void {
    while (this.microtasks.length > 0) {
      const next = this.microtasks.shift()
      next?.()
    }
  }

  fireDue(): void {
    while (true) {
      const due = this.earliestDue(this.currentMs)
      if (!due) break
      due.fired = true
      due.fire()
    }
  }

  advanceBy(deltaMs: number): void {
    const targetMs = this.currentMs + deltaMs
    while (true) {
      const due = this.earliestDue(targetMs)
      if (!due) break
      this.currentMs = due.fireAt
      due.fired = true
      due.fire()
    }
    this.currentMs = targetMs
  }

  private earliestDue(limitMs: number): ScheduledWatchTimer | undefined {
    let chosen: ScheduledWatchTimer | undefined
    for (const timer of this.timers) {
      if (timer.cancelled || timer.fired || timer.fireAt > limitMs) continue
      if (
        !chosen ||
        timer.fireAt < chosen.fireAt ||
        (timer.fireAt === chosen.fireAt && timer.id < chosen.id)
      ) {
        chosen = timer
      }
    }
    return chosen
  }
}

function makeEventNotification(
  watchId: number,
  events: readonly { readonly type: "change" | "rename"; readonly name: string | null }[],
): HostWatchNotification {
  return { type: "watch-event", watchId, kind: WatchBatchKind.events, events }
}

function makeOverflowNotification(watchId: number): HostWatchNotification {
  return { type: "watch-event", watchId, kind: WatchBatchKind.overflow, events: [] }
}

function createBatcherHarness(watchId = 1) {
  const clock = new ControlledWatchClock()
  const delivered: HostWatchNotification[] = []
  const sink = (event: KernelWorkerNotification) => {
    if (event.type === "watch-event") delivered.push(event)
  }
  const batcher = new HostWatchBatcher(watchId, () => sink, clock)
  return { clock, delivered, batcher }
}

async function settleMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve()
}

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const stop of cleanup.splice(0).toReversed()) await stop()
})

test("leading-edge delivery uses a microtask with zero timer delay and coalesces same-turn events", () => {
  const { clock, delivered, batcher } = createBatcherHarness()

  batcher.push(makeEventNotification(1, [{ type: "change", name: "a.txt" }]))
  expect(delivered).toHaveLength(0)
  expect(clock.pendingTimerCount).toBe(0)
  expect(clock.pendingMicrotaskCount).toBe(1)

  batcher.push(makeEventNotification(1, [{ type: "rename", name: "b.txt" }]))
  expect(clock.pendingTimerCount).toBe(0)
  expect(clock.pendingMicrotaskCount).toBe(1)

  clock.flushMicrotasks()
  expect(delivered).toHaveLength(1)
  expect(delivered[0]?.events).toEqual([
    { type: "change", name: "a.txt" },
    { type: "rename", name: "b.txt" },
  ])

  clock.setNow(HOST_WATCH_BURST_WINDOW_MS)
  batcher.push(makeEventNotification(1, [{ type: "change", name: "idle-again.txt" }]))
  expect(clock.pendingTimerCount).toBe(0)
  expect(clock.pendingMicrotaskCount).toBe(1)

  clock.flushMicrotasks()
  expect(delivered).toHaveLength(2)
  expect(delivered[1]?.events).toEqual([{ type: "change", name: "idle-again.txt" }])
})

test("burst accumulation preserves exact order without dedupe and overdue timer stamps wake time", () => {
  const { clock, delivered, batcher } = createBatcherHarness()

  batcher.push(makeEventNotification(1, [{ type: "change", name: "first" }]))
  clock.flushMicrotasks()
  expect(delivered).toHaveLength(1)

  clock.setNow(2)
  batcher.push(
    makeEventNotification(1, [
      { type: "rename", name: "old" },
      { type: "rename", name: "new" },
    ]),
  )
  expect(clock.pendingTimerCount).toBe(1)
  expect(clock.scheduledDelays).toEqual([HOST_WATCH_BURST_WINDOW_MS - 2])

  clock.setNow(4)
  batcher.push(makeEventNotification(1, [{ type: "change", name: "new" }]))
  batcher.push(makeEventNotification(1, [{ type: "change", name: "new" }]))
  expect(clock.pendingTimerCount).toBe(1)
  expect(delivered).toHaveLength(1)

  // Overdue timer fires late at t = 50 and updates lastDeliveredAt to 50.
  clock.setNow(50)
  clock.fireDue()
  expect(clock.pendingTimerCount).toBe(0)
  expect(delivered).toHaveLength(2)
  expect(delivered[1]?.events).toEqual([
    { type: "rename", name: "old" },
    { type: "rename", name: "new" },
    { type: "change", name: "new" },
    { type: "change", name: "new" },
  ])

  // Follow-up at t = 52 bursts for the remaining 6 ms instead of firing as idle.
  clock.setNow(52)
  batcher.push(makeEventNotification(1, [{ type: "change", name: "after-overdue" }]))
  expect(clock.pendingTimerCount).toBe(1)
  expect(clock.scheduledDelays.at(-1)).toBe(HOST_WATCH_BURST_WINDOW_MS - 2)
  clock.advanceBy(HOST_WATCH_BURST_WINDOW_MS - 2)
  expect(delivered).toHaveLength(3)
  expect(delivered[2]?.events).toEqual([{ type: "change", name: "after-overdue" }])
})

test("clock moving backward caps the burst delay at HOST_WATCH_BURST_WINDOW_MS", () => {
  const { clock, delivered, batcher } = createBatcherHarness()

  clock.setNow(100)
  batcher.push(makeEventNotification(1, [{ type: "change", name: "before-skew" }]))
  clock.flushMicrotasks()
  expect(delivered).toHaveLength(1)

  clock.setNow(90)
  batcher.push(makeEventNotification(1, [{ type: "change", name: "after-skew" }]))
  expect(clock.pendingTimerCount).toBe(1)
  expect(clock.scheduledDelays).toEqual([HOST_WATCH_BURST_WINDOW_MS])

  clock.advanceBy(HOST_WATCH_BURST_WINDOW_MS)
  expect(delivered).toHaveLength(2)
  expect(delivered[1]?.events).toEqual([{ type: "change", name: "after-skew" }])

  // Now lastDeliveredAt is 98, so t = 106 is idle again.
  clock.setNow(98 + HOST_WATCH_BURST_WINDOW_MS)
  batcher.push(makeEventNotification(1, [{ type: "change", name: "recovered-idle" }]))
  expect(clock.pendingTimerCount).toBe(0)
  expect(clock.pendingMicrotaskCount).toBe(1)
  clock.flushMicrotasks()
  expect(delivered).toHaveLength(3)
})

test("event count capacity flushes at 256 and pre-flushes before overflowing pending events", () => {
  const { clock, delivered, batcher } = createBatcherHarness()

  batcher.push(makeEventNotification(1, [{ type: "change", name: "lead" }]))
  clock.flushMicrotasks()
  expect(delivered).toHaveLength(1)

  clock.setNow(1)
  for (let i = 0; i < HOST_WATCH_MAX_EVENTS - 1; i++) {
    batcher.push(makeEventNotification(1, [{ type: "change", name: `e${i}` }]))
  }
  expect(delivered).toHaveLength(1)
  expect(clock.pendingTimerCount).toBe(1)

  batcher.push(makeEventNotification(1, [{ type: "change", name: "e255" }]))
  expect(delivered).toHaveLength(2)
  expect(delivered[1]?.events).toHaveLength(HOST_WATCH_MAX_EVENTS)
  expect(delivered[1]?.events[0]?.name).toBe("e0")
  expect(delivered[1]?.events[HOST_WATCH_MAX_EVENTS - 1]?.name).toBe("e255")
  expect(clock.pendingTimerCount).toBe(0)

  // Pre-append flush: 200 pending + 100 incoming flushes 200 first and buffers 100.
  clock.setNow(2)
  const firstChunk = Array.from({ length: 200 }, (_, i) => ({
    type: "change" as const,
    name: `p${i}`,
  }))
  const secondChunk = Array.from({ length: 100 }, (_, i) => ({
    type: "change" as const,
    name: `q${i}`,
  }))
  batcher.push(makeEventNotification(1, firstChunk))
  expect(delivered).toHaveLength(2)
  expect(clock.pendingTimerCount).toBe(1)

  batcher.push(makeEventNotification(1, secondChunk))
  expect(delivered).toHaveLength(3)
  expect(delivered[2]?.events).toHaveLength(200)
  expect(clock.pendingTimerCount).toBe(1)

  batcher.flush()
  expect(delivered).toHaveLength(4)
  expect(delivered[3]?.events).toHaveLength(100)
  expect(clock.pendingTimerCount).toBe(0)
})

test("byte budget flushes before 256 events and pre-flushes before exceeding 64 KiB", () => {
  const { clock, delivered, batcher } = createBatcherHarness()

  batcher.push(makeEventNotification(1, [{ type: "change", name: "lead" }]))
  clock.flushMicrotasks()

  // Exact 64 KiB hit: 64 events * (64 + 480 * 2) = 65,536 bytes -> flushes immediately with 0 pending timers.
  clock.setNow(1)
  const exactName = "e".repeat(480)
  expect(64 * (64 + exactName.length * 2)).toBe(HOST_WATCH_MAX_BYTES)
  for (let i = 0; i < 63; i++) {
    batcher.push(makeEventNotification(1, [{ type: "change", name: exactName }]))
  }
  expect(delivered).toHaveLength(1)
  expect(clock.pendingTimerCount).toBe(1)

  batcher.push(makeEventNotification(1, [{ type: "change", name: exactName }]))
  expect(delivered).toHaveLength(2)
  expect(delivered[1]?.events).toHaveLength(64)
  expect(clock.pendingTimerCount).toBe(0)

  // Pre-append byte overflow: buffer ~43 KiB (40 events), then push a ~32 KiB (30 events) notification.
  clock.setNow(2)
  const bigName = "n".repeat(512)
  const batchA = Array.from({ length: 40 }, (_, i) => ({
    type: "change" as const,
    name: `${bigName}-a${i}`,
  }))
  const batchB = Array.from({ length: 30 }, (_, i) => ({
    type: "change" as const,
    name: `${bigName}-b${i}`,
  }))
  batcher.push(makeEventNotification(1, batchA))
  expect(delivered).toHaveLength(2)
  expect(clock.pendingTimerCount).toBe(1)

  batcher.push(makeEventNotification(1, batchB))
  expect(delivered).toHaveLength(3)
  expect(delivered[2]?.events).toHaveLength(40)
  expect(clock.pendingTimerCount).toBe(1)

  batcher.flush()
  expect(delivered).toHaveLength(4)
  expect(delivered[3]?.events).toHaveLength(30)
  expect(clock.pendingTimerCount).toBe(0)
})

test("oversized single-mutation 512-link fan-out flushes prior buffer and delivers intact", () => {
  const { clock, delivered, batcher } = createBatcherHarness()

  batcher.push(makeEventNotification(1, [{ type: "change", name: "lead" }]))
  clock.flushMicrotasks()

  clock.setNow(1)
  batcher.push(makeEventNotification(1, [{ type: "change", name: "prior-1" }]))
  batcher.push(makeEventNotification(1, [{ type: "change", name: "prior-2" }]))
  expect(clock.pendingTimerCount).toBe(1)

  const fanout = Array.from({ length: 512 }, (_, i) => ({
    type: "change" as const,
    name: `l${i}`,
  }))
  batcher.push(makeEventNotification(1, fanout))
  expect(clock.pendingTimerCount).toBe(0)
  expect(delivered).toHaveLength(3)
  expect(delivered[1]?.events.map((event) => event.name)).toEqual(["prior-1", "prior-2"])
  expect(delivered[2]?.events).toHaveLength(512)
  expect(delivered[2]?.events[0]?.name).toBe("l0")
  expect(delivered[2]?.events[511]?.name).toBe("l511")
})

test("overflow discards buffered events, cancels timer and microtask, and posts immediately", () => {
  const { clock, delivered, batcher } = createBatcherHarness()

  // Overflow while leading-edge microtask is queued.
  batcher.push(makeEventNotification(1, [{ type: "change", name: "queued-microtask" }]))
  expect(clock.pendingMicrotaskCount).toBe(1)
  batcher.push(makeOverflowNotification(1))
  expect(delivered).toEqual([makeOverflowNotification(1)])
  clock.flushMicrotasks()
  expect(delivered).toHaveLength(1)

  // Overflow while burst timer is armed.
  clock.setNow(2)
  batcher.push(makeEventNotification(1, [{ type: "change", name: "buffered-1" }]))
  batcher.push(makeEventNotification(1, [{ type: "change", name: "buffered-2" }]))
  expect(clock.pendingTimerCount).toBe(1)

  batcher.push(makeOverflowNotification(1))
  expect(clock.pendingTimerCount).toBe(0)
  expect(delivered).toEqual([makeOverflowNotification(1), makeOverflowNotification(1)])
  clock.advanceBy(HOST_WATCH_BURST_WINDOW_MS * 2)
  expect(delivered).toHaveLength(2)
})

test("HostWatches filters unrelated sibling files and durable batches before queueing", async () => {
  const engine = new VfsEngine()
  const rootDriver = new TmpfsDriver({ volumeId: "tmpfs:root" })
  await engine.mount({ at: "/", driver: rootDriver, type: DriverKind.TMPFS })
  const root = await engine.openRoot("/", {}, ROOT_CALLER)
  cleanup.push(() => root.close())

  const seed = await root.open("target.txt", { access: "write", create: true })
  await seed.write(new Uint8Array([1]))
  await seed.close()

  const clock = new ControlledWatchClock(true)
  const delivered: HostWatchNotification[] = []
  const watches = new HostWatches(
    engine,
    () => (event) => {
      if (event.type === "watch-event") delivered.push(event)
    },
    clock,
  )
  cleanup.push(() => watches.endAll())

  const watchId = await watches.open("/target.txt", false)
  await settleMicrotasks()

  // Sibling file write is filtered out before entering the batcher.
  const other = await root.open("sibling.txt", { access: "write", create: true })
  await other.write(new Uint8Array([2]))
  await other.close()
  // Durable watermark is ignored before entering the batcher.
  engine.watches.emitDurableForDriver(rootDriver, {
    kind: "durable",
    volume: rootDriver.volumeId,
    commit: 1n,
    throughMutation: 1n,
  })
  await settleMicrotasks()
  expect(delivered).toHaveLength(0)
  expect(clock.pendingTimerCount).toBe(0)

  // Target file write still gets leading-edge microtask delivery with zero timer delay.
  const target = await root.open("target.txt", { access: "write" })
  await target.write(new Uint8Array([3]))
  await target.close()
  await settleMicrotasks()
  expect(delivered).toHaveLength(1)
  expect(delivered[0]?.watchId).toBe(watchId)
  expect(delivered[0]?.events).toEqual([{ type: "change", name: "target.txt" }])
  expect(clock.pendingTimerCount).toBe(0)
})

test("HostWatches normal root close flushes buffered events before closed; unmount, close, and endAll settle cleanly", async () => {
  const openedWatchRoots: Array<Awaited<ReturnType<VfsEngine["openRoot"]>>> = []
  class TrackingEngine extends VfsEngine {
    override async openRoot(...args: Parameters<VfsEngine["openRoot"]>) {
      const opened = await super.openRoot(...args)
      openedWatchRoots.push(opened)
      return opened
    }
  }
  const engine = new TrackingEngine()
  await engine.mount({
    at: "/",
    driver: new TmpfsDriver({ volumeId: "tmpfs:root" }),
    type: DriverKind.TMPFS,
  })
  const subMount = await engine.mount({
    at: "/sub",
    driver: new TmpfsDriver({ volumeId: "tmpfs:sub" }),
    type: DriverKind.TMPFS,
    createMountPoint: true,
  })

  const clock = new ControlledWatchClock(true)
  const delivered: HostWatchNotification[] = []
  const watches = new HostWatches(
    engine,
    () => (event) => {
      if (event.type === "watch-event") delivered.push(event)
    },
    clock,
  )

  // 1. Normal root close flushes buffered events first, then posts closed.
  const normalWatch = await watches.open("/sub", true)
  const normalWatchRoot = openedWatchRoots.at(-1)!
  await settleMicrotasks()
  const subRoot = await engine.openRoot("/sub", {}, ROOT_CALLER)
  const f1 = await subRoot.open("one", { access: "write", create: true })
  await f1.close()
  await settleMicrotasks()
  expect(delivered).toHaveLength(1)

  clock.setNow(2)
  const f2 = await subRoot.open("two", { access: "write", create: true })
  await f2.close()
  await settleMicrotasks()
  expect(clock.pendingTimerCount).toBe(1)
  expect(delivered).toHaveLength(1)

  await normalWatchRoot.close()
  await settleMicrotasks()
  expect(clock.pendingTimerCount).toBe(0)
  expect(delivered).toHaveLength(3)
  expect(delivered[1]).toEqual(
    makeEventNotification(normalWatch, [{ type: "rename", name: "two" }]),
  )
  expect(delivered[2]).toEqual({
    type: "watch-event",
    watchId: normalWatch,
    kind: WatchBatchKind.closed,
    events: [],
  })

  // 2. Detached unmount emits overflow gap then closed, cancelling any held timer.
  delivered.length = 0
  clock.setNow(10)
  const unmountWatch = await watches.open("/sub", true)
  await settleMicrotasks()
  const u1 = await subRoot.open("u1", { access: "write", create: true })
  await u1.close()
  await settleMicrotasks()
  expect(delivered).toHaveLength(1)
  clock.setNow(12)
  const u2 = await subRoot.open("u2", { access: "write", create: true })
  await u2.close()
  await settleMicrotasks()
  expect(clock.pendingTimerCount).toBe(1)

  await subRoot.close()
  await engine.unmount(subMount.id, { detach: true })
  await settleMicrotasks()
  expect(clock.pendingTimerCount).toBe(0)
  expect(delivered[1]).toEqual(makeOverflowNotification(unmountWatch))
  expect(delivered[2]).toEqual({
    type: "watch-event",
    watchId: unmountWatch,
    kind: WatchBatchKind.closed,
    events: [],
  })

  // 3. Explicit close() cancels held timer and discards buffered events without posting closed.
  delivered.length = 0
  const root = await engine.openRoot("/", {}, ROOT_CALLER)
  cleanup.push(() => root.close())
  const explicitWatch = await watches.open("/", true)
  await settleMicrotasks()
  clock.setNow(20)
  const a1 = await root.open("a1", { access: "write", create: true })
  await a1.close()
  await settleMicrotasks()
  expect(delivered).toHaveLength(1)

  clock.setNow(22)
  const a2 = await root.open("a2", { access: "write", create: true })
  await a2.close()
  await settleMicrotasks()
  expect(clock.pendingTimerCount).toBe(1)

  await watches.close(explicitWatch)
  expect(clock.pendingTimerCount).toBe(0)
  clock.advanceBy(HOST_WATCH_BURST_WINDOW_MS * 2)
  await settleMicrotasks()
  expect(clock.pendingTimerCount).toBe(0)
  expect(delivered).toHaveLength(1)

  // 4. endAll() cancels held timers on all watches and discards buffered events immediately.
  delivered.length = 0
  await watches.open("/", true)
  await watches.open("/", false)
  await settleMicrotasks()
  clock.setNow(100)
  const b1 = await root.open("b1", { access: "write", create: true })
  await b1.close()
  await settleMicrotasks()
  expect(delivered).toHaveLength(2)

  clock.setNow(102)
  const b2 = await root.open("b2", { access: "write", create: true })
  await b2.close()
  await settleMicrotasks()
  expect(clock.pendingTimerCount).toBe(2)

  watches.endAll()
  expect(clock.pendingTimerCount).toBe(0)
  clock.advanceBy(HOST_WATCH_BURST_WINDOW_MS * 2)
  await settleMicrotasks()
  expect(delivered).toHaveLength(2)

  // Opening a watch after endAll() leaks zero subscriptions/timers and emits nothing.
  await watches.open("/", true)
  await settleMicrotasks()
  expect(engine.watches.size).toBe(0)
  expect(clock.pendingTimerCount).toBe(0)
  expect(delivered).toHaveLength(2)
})

test("reentrant cancel during pre-flush suppresses the incoming oversized batch", () => {
  const clock = new ControlledWatchClock()
  const delivered: HostWatchNotification[] = []
  const batcher = new HostWatchBatcher(
    1,
    () => (notification) => {
      if (notification.type === "watch-event") delivered.push(notification)
      if (delivered.length === 2) batcher.cancel()
    },
    clock,
  )

  batcher.push(makeEventNotification(1, [{ type: "change", name: "lead" }]))
  clock.flushMicrotasks()
  expect(delivered).toHaveLength(1)

  clock.setNow(2)
  batcher.push(makeEventNotification(1, [{ type: "change", name: "buffered" }]))
  expect(clock.pendingTimerCount).toBe(1)

  const fanout = Array.from({ length: 512 }, (_, i) => ({
    type: "change" as const,
    name: `l${i}`,
  }))
  batcher.push(makeEventNotification(1, fanout))

  expect(delivered).toHaveLength(2)
  expect(delivered[1]?.events).toEqual([{ type: "change", name: "buffered" }])
  expect(clock.pendingTimerCount).toBe(0)
})
