import { NodeKinds } from "../../../core/node-kinds.js"
import { WatchBatchKind } from "../../../core/watch-batch-kind.js"
import { encodeBytePath } from "../../bytes.js"
import type { VfsEngine } from "../../engine.js"
import { ROOT_CALLER, type WatchBatch } from "../../types.js"
import {
  closedHostWatchNotification,
  hostWatchEventsNotification,
  toHostWatchNotification,
} from "../page-replies.js"
import type { HostWatchNotification, KernelEventSink } from "../protocol.js"

/** Burst coalescing window after a delivered host watch notification. */
export const HOST_WATCH_BURST_WINDOW_MS = 8

/** Maximum buffered events per watch before flushing immediately. */
export const HOST_WATCH_MAX_EVENTS = 256

/** Maximum estimated payload bytes buffered per watch before flushing immediately. */
export const HOST_WATCH_MAX_BYTES = 64 * 1024

const HOST_WATCH_EVENT_OVERHEAD_BYTES = 64
const UTF16_CODE_UNIT_BYTES = 2

type WatchRoot = Awaited<ReturnType<VfsEngine["openRoot"]>>
type HostWatchEvent = HostWatchNotification["events"][number]

/** Monotonic clock, timer, and microtask source for host watch burst batching. */
export interface HostWatchClock {
  now(): number
  /** Run `fire` once after `delayMs`; the returned function cancels it. */
  after(delayMs: number, fire: () => void): () => void
  /** Schedule `fire` on the microtask queue. */
  microtask(fire: () => void): void
}

const HOST_WATCH_CLOCK: HostWatchClock = {
  now: () => performance.now(),
  after(delayMs, fire) {
    const timer = setTimeout(fire, delayMs)
    return () => clearTimeout(timer)
  },
  microtask: (fire) => queueMicrotask(fire),
}

function hostWatchEventsBytes(events: readonly HostWatchEvent[]): number {
  let bytes = 0
  for (const event of events) {
    const nameBytes = event.name === null ? 0 : event.name.length * UTF16_CODE_UNIT_BYTES
    bytes += HOST_WATCH_EVENT_OVERHEAD_BYTES + nameBytes
  }
  return bytes
}

/**
 * Per-watch transport batcher: delivers idle edits on a microtask, coalesces follow-up bursts
 * inside an 8 ms / 256-event / 64 KiB window in exact commit order, keeps single-mutation
 * fan-outs intact, flushes synchronously on barriers, and cancels cleanly on close or disposal.
 */
export class HostWatchBatcher {
  private pendingEvents: HostWatchEvent[] = []
  private pendingBytes = 0
  private lastDeliveredAt: number | undefined
  private cancelTimer: (() => void) | undefined
  private microtaskPending = false
  private scheduleGen = 0
  private closed = false

  constructor(
    private readonly watchId: number,
    private readonly emitEvent: () => KernelEventSink | undefined,
    private readonly clock: HostWatchClock = HOST_WATCH_CLOCK,
  ) {}

  push(notification: HostWatchNotification): void {
    if (this.closed) return
    if (notification.kind === WatchBatchKind.overflow) {
      this.pushOverflow(notification)
      return
    }
    if (notification.kind !== WatchBatchKind.events) return
    this.pushEvents(notification.events)
  }

  /** Synchronously emit buffered events and cancel any armed timer or microtask. */
  flush(): void {
    if (this.closed) return
    this.cancelScheduled()
    if (this.pendingEvents.length === 0) return
    const events = this.pendingEvents
    this.pendingEvents = []
    this.pendingBytes = 0
    this.emitEvents(events)
  }

  /** Cancel any armed timer/microtask, discard buffered events, and stop further delivery. */
  cancel(): void {
    if (this.closed) return
    this.closed = true
    this.cancelScheduled()
    this.pendingEvents = []
    this.pendingBytes = 0
  }

  private pushOverflow(notification: HostWatchNotification): void {
    this.cancelScheduled()
    this.pendingEvents = []
    this.pendingBytes = 0
    this.lastDeliveredAt = this.clock.now()
    this.emitEvent()?.(notification)
  }

  private pushEvents(events: readonly HostWatchEvent[]): void {
    const incomingCount = events.length
    if (incomingCount === 0) return
    const incomingBytes = hostWatchEventsBytes(events)
    if (this.wouldExceedCapacity(incomingCount, incomingBytes)) {
      this.flush()
      if (this.closed) return
    }
    if (incomingCount >= HOST_WATCH_MAX_EVENTS || incomingBytes >= HOST_WATCH_MAX_BYTES) {
      this.cancelScheduled()
      this.emitEvents(events)
      return
    }
    for (const event of events) this.pendingEvents.push(event)
    this.pendingBytes += incomingBytes
    if (this.atCapacity()) {
      this.flush()
      return
    }
    this.scheduleFlush()
  }

  private wouldExceedCapacity(incomingCount: number, incomingBytes: number): boolean {
    if (this.pendingEvents.length === 0) return false
    return (
      this.pendingEvents.length + incomingCount > HOST_WATCH_MAX_EVENTS ||
      this.pendingBytes + incomingBytes > HOST_WATCH_MAX_BYTES
    )
  }

  private atCapacity(): boolean {
    return (
      this.pendingEvents.length >= HOST_WATCH_MAX_EVENTS ||
      this.pendingBytes >= HOST_WATCH_MAX_BYTES
    )
  }

  private scheduleFlush(): void {
    if (this.microtaskPending || this.cancelTimer !== undefined) return
    const delayMs = this.remainingWindowMs(this.clock.now())
    if (delayMs === 0) {
      this.scheduleMicrotask()
      return
    }
    this.scheduleTimer(delayMs)
  }

  private remainingWindowMs(now: number): number {
    if (this.lastDeliveredAt === undefined) return 0
    const elapsed = now - this.lastDeliveredAt
    if (elapsed < 0) return HOST_WATCH_BURST_WINDOW_MS
    if (elapsed >= HOST_WATCH_BURST_WINDOW_MS) return 0
    return HOST_WATCH_BURST_WINDOW_MS - elapsed
  }

  private scheduleMicrotask(): void {
    const gen = ++this.scheduleGen
    this.microtaskPending = true
    this.clock.microtask(() => {
      if (this.closed || gen !== this.scheduleGen) return
      this.microtaskPending = false
      this.flush()
    })
  }

  private scheduleTimer(delayMs: number): void {
    const gen = ++this.scheduleGen
    let fired = false
    const cancel = this.clock.after(delayMs, () => {
      fired = true
      if (this.closed || gen !== this.scheduleGen) return
      this.cancelTimer = undefined
      this.flush()
    })
    if (!fired && !this.closed && gen === this.scheduleGen) {
      this.cancelTimer = cancel
    }
  }

  private cancelScheduled(): void {
    const cancel = this.cancelTimer
    this.scheduleGen++
    this.cancelTimer = undefined
    this.microtaskPending = false
    cancel?.()
  }

  private emitEvents(events: readonly HostWatchEvent[]): void {
    this.lastDeliveredAt = this.clock.now()
    this.emitEvent()?.(hostWatchEventsNotification(this.watchId, events))
  }
}

interface ActiveWatch {
  readonly controller: AbortController
  readonly batcher: HostWatchBatcher
  cancelled: boolean
  done: Promise<void>
}

/**
 * The page's filesystem watches. Each pumps one rooted watch into batched host notifications
 * until the page closes it, its mount goes away, or disposal ends every watch.
 */
export class HostWatches {
  private readonly watches = new Map<number, ActiveWatch>()
  private nextId = 1
  /** Disposal ended every watch: a later one ends at once. */
  private ended = false

  constructor(
    private readonly engine: VfsEngine,
    private readonly emitEvent: () => KernelEventSink | undefined,
    private readonly clock: HostWatchClock = HOST_WATCH_CLOCK,
  ) {}

  /** Watch `path`: a directory, recursively if asked, or one file through its parent. */
  async open(path: string, recursive: boolean): Promise<number> {
    const raw = encodeBytePath(path)
    const st = await this.engine.statPath(raw, { follow: true })
    let root: WatchRoot
    let watchRecursive = recursive
    let filterFile: string | undefined
    if (st.kind === NodeKinds.DIRECTORY) {
      root = await this.engine.openRoot(raw, {}, ROOT_CALLER)
    } else {
      const parent = await this.engine.openParentRootForPath(raw, ROOT_CALLER)
      root = parent.parentRoot
      watchRecursive = false
      filterFile = st.version.file
    }
    const watchId = this.nextId++
    if (this.ended) {
      await root.close().catch(() => {})
      return watchId
    }
    const ac = new AbortController()
    const batcher = new HostWatchBatcher(watchId, this.emitEvent, this.clock)
    const entry: ActiveWatch = {
      controller: ac,
      batcher,
      cancelled: false,
      done: Promise.resolve(),
    }
    entry.done = Promise.resolve().then(() =>
      this.pump(watchId, entry, root, watchRecursive, filterFile, ac.signal),
    )
    this.watches.set(watchId, entry)
    return watchId
  }

  /** Flush all buffered watch notifications synchronously before a barrier reply. */
  flushAll(): void {
    for (const entry of this.watches.values()) {
      if (!entry.cancelled) entry.batcher.flush()
    }
  }

  async close(watchId: number): Promise<void> {
    const watch = this.watches.get(watchId)
    if (!watch) return
    watch.cancelled = true
    watch.batcher.cancel()
    watch.controller.abort()
    await watch.done
  }

  /** End every watch now, cancelling timers and discarding buffered events immediately. */
  endAll(): void {
    this.ended = true
    for (const entry of this.watches.values()) {
      entry.cancelled = true
      entry.batcher.cancel()
      entry.controller.abort()
    }
    this.watches.clear()
  }

  private async pump(
    watchId: number,
    entry: ActiveWatch,
    root: WatchRoot,
    recursive: boolean,
    filterFile: string | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      for await (const batch of root.watch({ recursive, signal })) {
        if (entry.cancelled) break
        this.emitBatch(watchId, entry, batch, filterFile)
      }
    } catch {
      // Aborted or unmounted
    } finally {
      if (!entry.cancelled) entry.batcher.flush()
      entry.batcher.cancel()
      await root.close().catch(() => {})
      this.watches.delete(watchId)
      if (!entry.cancelled) this.emitEvent()?.(closedHostWatchNotification(watchId))
    }
  }

  private emitBatch(
    watchId: number,
    entry: ActiveWatch,
    batch: WatchBatch,
    filterFile: string | undefined,
  ): void {
    const notification = toHostWatchNotification(watchId, batch, filterFile)
    if (notification) entry.batcher.push(notification)
  }
}
