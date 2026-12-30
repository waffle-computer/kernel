/** Watching files from the page, for `runtime.filesystem.watch`. All watches of a page share one queue. */
import { type FileWatches, watchPath, type WatchesInRust } from "../core.ts"
import type { PageOwner } from "../core/page-in-rust.ts"
import { inTypeScript } from "./own/page-in-typescript.ts"
import { Change, Bit, Event, EVENT_BYTES, InotifyState } from "../tables/watches.ts"
import { ROOT_INO } from "../tables/files.ts"
import { Inotify, INOTIFY_BASE } from "../tables/rows.ts"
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
    private readonly kernel: PageOwner,
    private readonly files: PageFiles,
    private readonly watches: FileWatches | undefined,
    /** The same calls in Rust, when the system has that core. */
    private readonly inRust?: WatchesInRust | undefined,
  ) {}

  /** From when this is answered, `onBatch` hears of every change. The answer ends it. */
  async watch(path: string, options: WatchOptions): Promise<() => Promise<void>> {
    const watcher = { ...options, events: [] }
    const mask = WANTED | Bit.MASK_ADD | (options.recursive ? Bit.RECURSIVE : 0)
    const number = await this.files.patient(() => {
      const given = this.inRust
        ? this.addInRust(this.inRust, path, mask)
        : this.add(path, mask)
      if (given > 0) this.enter(given, watcher)
      return given
    })
    // Nobody would stop its lookout.
    if (this.isOver) throw canceled()
    if (number < 0) throw new Error(`cannot watch ${path}: ${number}`)
    this.beginLooking()
    return () => this.leave(number, watcher)
  }
  private beginLooking(): void {
    // The file may be gone again by now, and then nobody would stop it.
    if (this.watchers.size === 0) return
    this.lookout ??= new Lookout(
      this.kernel.words,
      INOTIFY_BASE + this.inotify! * Inotify.WORDS + Inotify.PageWake,
      () => this.look(),
    )
  }
  /** In the same step in which the tables have named the number, because others who leave it look here whether anybody has it. */
  private enter(number: number, watcher: Watcher): void {
    const all = this.watchers.get(number) ?? new Set()
    this.watchers.set(number, all)
    all.add(watcher)
  }
  private add(path: string, mask: number): number {
    const { files, watches } = this
    if (files.inRust || !watches) throw new Error("no comparison watch tables")
    const kernel = inTypeScript(this.kernel)
    const add = (): number => {
      files.actFor(0, 0)
      const inotify = this.inotify ?? watches.open(InotifyState.PAGE)
      // None is free now, and the next call may find one.
      if (inotify < 0) return inotify
      this.inotify = inotify
      return watchPath(files, watches, inotify, ROOT_INO, path, mask)
    }
    return files.withNames(() => kernel.update(add))
  }
  private addInRust(inRust: WatchesInRust, path: string, mask: number): number {
    if (this.inotify === undefined) {
      const inotify = inRust.open()
      if (inotify < 0) return inotify
      this.inotify = inotify
    }
    return inRust.add(path, mask)
  }
  private async leave(number: number, watcher: Watcher): Promise<void> {
    const all = this.watchers.get(number)
    if (!all?.delete(watcher) || all.size > 0) return
    this.forget(number)
    const remove = (): number => this.watches!.remove(this.inotify!, number)
    await this.files.patient(() => {
      // Somebody may have begun to watch the same file meanwhile.
      if (this.watchers.has(number)) return 0
      return this.inRust ? this.inRust.remove(number) : inTypeScript(this.kernel).update(remove)
    })
  }
  /** With nobody left the page no longer looks. The next watch begins that again. */
  private forget(number: number): void {
    this.watchers.delete(number)
    if (this.watchers.size > 0) return
    this.lookout?.stop()
    this.lookout = undefined
  }

  /** Settled when all that has happened before was handed over. */
  async flush(): Promise<void> {
    const isDone = (): boolean => this.isOver || this.inotify === undefined || this.handOver()
    if (!isDone()) await this.kernel.mutex.again(() => isDone() || undefined)
  }
  /** The page never waits here: with the lock taken, it asks for it and comes again. */
  private look(): void {
    if (this.isOver || this.handOver() || this.isAsking) return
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
    try {
      let count: number | undefined
      do count = this.takeSome()
      while (count !== undefined && count > 0)
      return count !== undefined
    } finally {
      this.deliver()
    }
  }
  /** Notes as many events as the buffer holds. Answers how many bytes that were, or nothing when somebody else has the lock. */
  private takeSome(): number | undefined {
    if (this.inRust) {
      const taken = this.inRust.take(this.buffer)
      if (taken !== undefined) this.noteAll(taken)
      return taken
    }
    let count = 0
    try {
      const isFree = inTypeScript(this.kernel).tryUpdate(() => {
        count = this.watches!.takeFor(this.inotify!, this.buffer)
      })
      return isFree ? count : undefined
    } finally {
      // The tables have them no more, also when something throws after the change.
      this.noteAll(count)
    }
  }
  private noteAll(count: number): void {
    if (count <= 0) return
    this.sort(count)
    this.lookout?.sooner()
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
      this.forget(number)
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
