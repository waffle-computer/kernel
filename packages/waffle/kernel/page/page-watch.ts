/** Watching files from the page, for `runtime.filesystem.watch`. All watches of a page share one queue. */
import {
  type Kernel,
  Change,
  ROOT_INO,
  Inotify,
  INOTIFY_BASE,
  Bit,
  Event,
  EVENT_BYTES,
  type FileWatches,
  InotifyState,
  watchPath,
  type WatchesInRust,
} from "../core.ts"
import { Lookout } from "../events/lookout.ts"
import { reportLater, tell } from "./own/callbacks.ts"
import { canceled } from "./own/last-calls.ts"
import type { PageFiles } from "./page-files.ts"
import { type WatchBatch, WatchBatchKind, type WatchEvent, WatchEventType } from "./watch-batch.ts"

export interface WatchOptions {
  /** Everything below it as well. */
  readonly recursive?: boolean
  readonly onBatch: (batch: WatchBatch) => void
}

const RENAMES =
  Change.CREATED | Change.DELETED | Change.MOVED_FROM | Change.MOVED_TO | Change.GONE | Change.MOVED
const WANTED = RENAMES | Change.WRITTEN | Change.ATTRIBUTES
const CHUNK = 65536
/** From the place of a byte to that of its word. */
const WORD_SHIFT = 2
const decoder = new TextDecoder()

interface Watcher extends WatchOptions {
  readonly events: WatchEvent[]
}

export class PageWatches {
  private inotify: number | undefined
  private lookout: Lookout | undefined
  /** Who watches, by the number of the watch. A file has one, however many watch it. */
  private readonly watchers = new Map<number, Set<Watcher>>()
  private readonly buffer = new Uint8Array(CHUNK)
  /** It waits for the lock. */
  private isAsking = false
  private isOver = false
  constructor(
    private readonly kernel: Kernel,
    private readonly files: PageFiles,
    private readonly watches: FileWatches,
    /** The same calls in Rust, when the system has that core. */
    private readonly inRust?: WatchesInRust | undefined,
  ) {}

  /** From when this is answered, `onBatch` hears of every change. The answer ends it. */
  async watch(path: string, options: WatchOptions): Promise<() => Promise<void>> {
    const mask = WANTED | Bit.MASK_ADD | (options.recursive ? Bit.RECURSIVE : 0)
    const add = (): number => this.add(path, mask)
    const number = await this.files.patient(
      () => this.addInRust(path, mask) ?? this.files.withNames(() => this.kernel.update(add)),
    )
    // Nobody would stop its lookout.
    if (this.isOver) throw canceled()
    if (number < 0) throw new Error(`cannot watch ${path}: ${number}`)
    this.lookout ??= new Lookout(
      this.kernel.words,
      INOTIFY_BASE + this.inotify! * Inotify.WORDS + Inotify.PageWake,
      () => this.look(),
    )
    const all = this.watchers.get(number) ?? new Set()
    this.watchers.set(number, all)
    const watcher = { ...options, events: [] }
    all.add(watcher)
    return () => this.leave(number, watcher)
  }
  private add(path: string, mask: number): number {
    const { files, watches } = this
    files.actFor(0, 0)
    const inotify = this.inotify ?? watches.open(InotifyState.PAGE)
    // None is free now, and the next call may find one.
    if (inotify < 0) return inotify
    this.inotify = inotify
    return watchPath(files, watches, inotify, ROOT_INO, path, mask)
  }
  /** Nothing when TypeScript has to do it. */
  private addInRust(path: string, mask: number): number | undefined {
    const { inRust } = this
    if (!inRust) return undefined
    if (this.inotify === undefined) {
      const inotify = inRust.open()
      if (inotify === undefined || inotify < 0) return inotify
      this.inotify = inotify
    }
    return inRust.add(path, mask)
  }
  private async leave(number: number, watcher: Watcher): Promise<void> {
    const all = this.watchers.get(number)
    if (!all?.delete(watcher) || all.size > 0) return
    this.watchers.delete(number)
    const remove = (): number => this.watches.remove(this.inotify!, number)
    await this.files.patient(() => this.inRust?.remove(number) ?? this.kernel.update(remove))
  }

  /** The page never waits here: with the lock taken, it asks for it and comes again. */
  private look(): void {
    try {
      if (this.isOver || this.handOver() || this.isAsking) return
    } catch (error) {
      // Whoever calls this looks again later.
      return reportLater(error)
    }
    this.isAsking = true
    const again = this.kernel.mutex.again(() => {
      // Before the work, because that may throw.
      this.isAsking = false
      if (this.isOver || this.handOver()) return true
      this.isAsking = true
      return undefined
    })
    void again.catch(reportLater)
  }
  /** Hands over what has happened. False when somebody else has the lock, and there may be more. */
  private handOver(): boolean {
    let count = this.take()
    while (count !== undefined && count > 0) {
      this.sort(count)
      this.lookout?.sooner()
      count = this.take()
    }
    this.deliver()
    return count !== undefined
  }
  /** Fills the buffer with what has happened, and answers how many bytes that is. Nothing when somebody else has the lock. */
  private take(): number | undefined {
    const { inRust, kernel, watches, buffer } = this
    const taken = inRust?.take(buffer)
    if (taken !== undefined) return taken
    let count = 0
    const isFree = kernel.tryUpdate(() => void (count = watches.takeFor(this.inotify!, buffer)))
    return isFree ? count : undefined
  }
  private sort(count: number): void {
    const { buffer } = this
    const words = new Int32Array(buffer.buffer, 0, count >> WORD_SHIFT)
    for (let at = 0; at < count;) {
      const mask = words[(at >> WORD_SHIFT) + Event.Mask]!
      const bytes = words[(at >> WORD_SHIFT) + Event.NameBytes]!
      const from = at + EVENT_BYTES
      const name =
        bytes === 0 ? null : decoder.decode(buffer.subarray(from, from + bytes)).replace(/\0+$/, "")
      this.note(words[at >> WORD_SHIFT]!, mask, name)
      at = from + bytes
    }
  }
  private note(number: number, mask: number, name: string | null): void {
    if (mask & Bit.OVERFLOW) return this.tellAll({ kind: WatchBatchKind.overflow, events: [] })
    const all = this.watchers.get(number)
    if (!all) return
    if (mask & Bit.IGNORED) {
      this.deliver()
      this.watchers.delete(number)
      for (const { onBatch } of all) tell(onBatch, { kind: WatchBatchKind.closed, events: [] })
      return
    }
    const event: WatchEvent = {
      type: mask & RENAMES ? WatchEventType.rename : WatchEventType.change,
      name,
    }
    for (const { events, recursive } of all)
      if (recursive || !name?.includes("/")) events.push(event)
  }
  private tellAll(batch: WatchBatch): void {
    this.deliver()
    for (const all of this.watchers.values()) for (const { onBatch } of all) tell(onBatch, batch)
  }
  private deliver(): void {
    for (const all of this.watchers.values())
      for (const { events, onBatch } of all)
        if (events.length > 0)
          tell(onBatch, { kind: WatchBatchKind.events, events: events.splice(0) })
  }
  /** Nobody hears of anything from then on, and nobody asks for the lock. */
  stop(): void {
    this.isOver = true
    this.lookout?.stop()
  }
}
