/** Watching files from the page, for `runtime.filesystem.watch`. All watches of a page share one queue. */
import {
  type Files,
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
} from "../core.ts"
import { Lookout } from "../events/lookout.ts"
import { reportLater, tell } from "./own/callbacks.ts"

export const WatchBatchKind = { events: "events", overflow: "overflow", closed: "closed" } as const
export const WatchEventType = { change: "change", rename: "rename" } as const
export interface WatchEvent {
  readonly type: (typeof WatchEventType)[keyof typeof WatchEventType]
  /** From what is watched, or null for that itself. */
  readonly name: string | null
}
export type WatchBatch =
  | { readonly kind: typeof WatchBatchKind.events; readonly events: readonly WatchEvent[] }
  /** More happened than there was room for. Whoever keeps a picture of the files looks at all of them again. */
  | { readonly kind: typeof WatchBatchKind.overflow; readonly events: readonly [] }
  | { readonly kind: typeof WatchBatchKind.closed; readonly events: readonly [] }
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
  constructor(
    private readonly kernel: Kernel,
    private readonly files: Files,
    private readonly watches: FileWatches,
  ) {}

  /** From when this is answered, `onBatch` hears of every change. The answer ends it. */
  async watch(path: string, options: WatchOptions): Promise<() => Promise<void>> {
    const add = (): number => {
      this.files.actFor(0, 0)
      this.inotify ??= this.watches.open(InotifyState.PAGE)
      return watchPath(
        this.files,
        this.watches,
        this.inotify,
        ROOT_INO,
        path,
        WANTED | Bit.MASK_ADD | (options.recursive ? Bit.RECURSIVE : 0),
      )
    }
    const number = await this.files.patient(() =>
      this.files.withNames(() => this.kernel.update(add)),
    )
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
  private async leave(number: number, watcher: Watcher): Promise<void> {
    const all = this.watchers.get(number)
    if (!all?.delete(watcher) || all.size > 0) return
    this.watchers.delete(number)
    await this.files.patient(() =>
      this.kernel.update(() => this.watches.remove(this.inotify!, number)),
    )
  }

  /** The page never waits here: with the lock taken, it asks for it and comes again. */
  private look(): void {
    try {
      if (this.handOver() || this.isAsking) return
    } catch (error) {
      // Whoever calls this looks again later.
      return reportLater(error)
    }
    this.isAsking = true
    const again = this.kernel.mutex.again(() => {
      // Before the work, because that may throw.
      this.isAsking = false
      if (this.handOver()) return true
      this.isAsking = true
      return undefined
    })
    void again.catch(reportLater)
  }
  /** Hands over what has happened. False when somebody else has the lock, and there may be more. */
  private handOver(): boolean {
    let count = 0
    const take = (): void => void (count = this.watches.takeFor(this.inotify!, this.buffer))
    let isFree = this.kernel.tryUpdate(take)
    while (isFree && count > 0) {
      this.sort(count)
      this.lookout?.sooner()
      isFree = this.kernel.tryUpdate(take)
    }
    this.deliver()
    return isFree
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
  stop(): void {
    this.lookout?.stop()
  }
}
