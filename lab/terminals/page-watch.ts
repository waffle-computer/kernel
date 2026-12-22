/** Watching files from the page, as `runtime.filesystem.watch` does on main. All watches of a page share one queue. */
import type { Files } from "../combined/files.ts"
import type { Kernel } from "../combined/kernel/kernel.ts"
import { Change } from "../files/src/shared/witness.ts"
import { ROOT_INO } from "../files/src/store.ts"
import { Inotify, INOTIFY_BASE } from "./kernel/rows.ts"
import { Bit, Event, EVENT_BYTES, type FileWatches, InotifyState } from "./kernel/watches.ts"
import { Lookout } from "./lookout.ts"
import { watchPath } from "./watch-calls.ts"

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

const RENAMES = Change.CREATED | Change.DELETED | Change.MOVED_FROM | Change.MOVED_TO | Change.GONE | Change.MOVED
const WANTED = RENAMES | Change.WRITTEN | Change.ATTRIBUTES
const CHUNK = 65536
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
  private isLookingAgain = false
  constructor(private readonly kernel: Kernel, private readonly files: Files, private readonly watches: FileWatches) {}

  /** From when this is answered, `onBatch` hears of every change. The answer ends it. */
  async watch(path: string, options: WatchOptions): Promise<() => Promise<void>> {
    const add = (): number => {
      this.inotify ??= this.watches.open(InotifyState.PAGE)
      return watchPath(this.files, this.watches, this.inotify, ROOT_INO, path, WANTED | Bit.MASK_ADD | (options.recursive ? Bit.RECURSIVE : 0))
    }
    const first = await this.change(add)
    const number = this.files.wantsNames(first) ? this.files.withNames(() => this.kernel.update(add)) : first
    if (number < 0) throw new Error(`cannot watch ${path}: ${number}`)
    this.lookout ??= new Lookout(this.kernel.words, INOTIFY_BASE + this.inotify! * Inotify.WORDS + Inotify.PageWake, () => this.look())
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
    await this.change(() => this.watches.remove(this.inotify!, number))
  }
  private async change<T>(work: () => T): Promise<T> {
    await this.kernel.lockAsync()
    const result = work()
    this.kernel.commit()
    return result
  }

  /** Hands over what has happened. The page never waits here: with the lock taken, it comes again. */
  private look(): void {
    let count = 0
    while (this.kernel.tryUpdate(() => void (count = this.watches.takeFor(this.inotify!, this.buffer)))) {
      if (count === 0) return this.deliver()
      this.sort(count)
      this.lookout?.sooner()
    }
    this.deliver()
    if (this.isLookingAgain) return
    this.isLookingAgain = true
    setTimeout(() => {
      this.isLookingAgain = false
      this.look()
    }, 0)
  }
  private sort(count: number): void {
    const { buffer } = this
    const words = new Int32Array(buffer.buffer, 0, count >> 2)
    for (let at = 0; at < count; ) {
      const mask = words[(at >> 2) + Event.Mask]!
      const bytes = words[(at >> 2) + Event.NameBytes]!
      const from = at + EVENT_BYTES
      const name = bytes === 0 ? null : decoder.decode(buffer.subarray(from, from + bytes)).replace(/\0+$/, "")
      this.note(words[at >> 2]!, mask, name)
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
      for (const { onBatch } of all) onBatch({ kind: WatchBatchKind.closed, events: [] })
      return
    }
    const event: WatchEvent = { type: mask & RENAMES ? WatchEventType.rename : WatchEventType.change, name }
    for (const { events, recursive } of all) if (recursive || !name?.includes("/")) events.push(event)
  }
  private tellAll(batch: WatchBatch): void {
    this.deliver()
    for (const all of this.watchers.values()) for (const { onBatch } of all) onBatch(batch)
  }
  private deliver(): void {
    for (const all of this.watchers.values())
      for (const { events, onBatch } of all) if (events.length > 0) onBatch({ kind: WatchBatchKind.events, events: events.splice(0) })
  }
  stop(): void {
    this.lookout?.stop()
  }
}
