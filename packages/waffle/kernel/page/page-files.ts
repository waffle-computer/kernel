/** The files as a page uses them. Whoever has a page wait for them does it here, and so no longer than the end of its runtime allows. */
import { Whence } from "../abi/wire.ts"
import { PageTurns } from "./own/page-turns.ts"
import {
  type DirSink,
  Files,
  DiskState,
  Durable,
  Head,
  StoreErrno,
  type KernelLayout,
  PAGE_OWNER,
  type PageFilesInRust,
  type StoreStat,
} from "../core.ts"
import type { LastCalls } from "./own/last-calls.ts"

const DISK_PRESENT = 0

export class PageFiles extends Files {
  private readonly turns: PageTurns | undefined

  constructor(
    memory: SharedArrayBuffer,
    at: KernelLayout,
    readonly lastCalls: LastCalls,
    /** The same calls in Rust, as far as they are there and the system has that core. */
    readonly inRust?: PageFilesInRust | undefined,
  ) {
    super(memory, at, PAGE_OWNER + 1)
    // A page may not sleep.
    this.lock.mayPark = false
    if (inRust) this.turns = new PageTurns(inRust, this)
  }
  override patient(work: () => number): Promise<number> {
    if (this.turns) return this.turns.run(work)
    return super.patient(this.lastCalls.step(this.w, work))
  }

  override get isLost(): boolean {
    return Atomics.load(this.w, Head.DISK_GONE) !== DISK_PRESENT
  }
  override get isDurable(): boolean {
    return this.w[Head.DURABLE] === Durable.DISK
  }
  override askSync(): number {
    const { w } = this
    const ticket = Atomics.add(w, Head.SYNC_WANT, 1) + 1
    Atomics.store(w, Head.DISK_IDLE, DiskState.AWAKE)
    Atomics.add(w, Head.DISK_WAKE, 1)
    Atomics.notify(w, Head.DISK_WAKE)
    return ticket
  }

  override inoOf(handle: number): number {
    return this.inRust?.rows.rowOf(handle) ?? super.inoOf(handle)
  }
  override identityOf(row: number): number {
    return this.inRust?.rows.identityOf(row) ?? super.identityOf(row)
  }
  isComputed(row: number): boolean {
    return this.inRust?.rows.isComputed(row) ?? this.paths.isComputed(row)
  }
  /** Whether programs may have mapped the open file, see `PageFileRows`. */
  mayBeMapped(handle: number): boolean {
    return this.inRust?.rows.mayBeMapped(this.inoOf(handle)) ?? false
  }
  override isElsewhere(row: number): boolean {
    return this.inRust ? this.inRust.rows.sourceSlot(row) !== 0 : super.isElsewhere(row)
  }

  /** A handle keeps the row. Only a positive hint needs a consistent look at the source. */
  sourceOfOpen(handle: number): Int32Array | number | undefined {
    const row = this.inoOf(handle)
    const { inRust } = this
    if (!inRust) return this.sourceOf(row)
    if (!inRust.rows.sourceSlot(row)) return undefined
    const seen = inRust.statOpen(handle)
    if (typeof seen !== "object") return seen ?? -StoreErrno.BADF
    return seen.aux === 0 ? undefined : seen.source
  }

  /** The row might have changed since the search. Only hold decides whether it still has these contents pending. */
  holdPending(row: number): number {
    const { inRust } = this
    const source = inRust ? inRust.rows.candidate(row) : this.sourceOf(row)
    return source ? this.hold(row, source) : 0
  }
  override fillContents(row: number, source: Int32Array, bytes: Uint8Array): number {
    return this.turns?.fill(row, source, bytes) ?? super.fillContents(row, source, bytes)
  }
  /** Rust keeps it as a file of the page's own process, and closes it. */
  override hold(ino: number, source: Int32Array): number {
    const { inRust } = this
    return inRust ? inRust.sure(inRust.hold(ino, source)) : super.hold(ino, source)
  }
  override close(handle: number): number {
    return this.inRust?.close(handle) ?? super.close(handle)
  }
  // Whoever has opened a file also looks at it, reads, writes and lists it, and has its position.

  override fstat(handle: number, into: StoreStat): number {
    const seen = this.inRust?.statOpen(handle)
    if (seen === undefined) return super.fstat(handle, into)
    if (typeof seen === "number") return seen
    Object.assign(into, seen)
    return 0
  }

  override readNext(handle: number, into: Uint8Array, shared: boolean): number {
    const inRust = this.byRust(handle, (files) => files.readNext(handle, into))
    return inRust ?? super.readNext(handle, into, shared)
  }
  override read(handle: number, into: Uint8Array, place: number): number {
    const inRust = this.byRust(handle, (files) => files.read(handle, into, place))
    return inRust ?? super.read(handle, into, place)
  }
  override writeNext(handle: number, from: Uint8Array, to?: number): number {
    const inRust = this.byRust(handle, (files) => files.write(handle, from, to))
    return inRust ?? super.writeNext(handle, from, to)
  }
  override truncate(handle: number, bytes: number): number {
    const inRust = this.byRust(handle, (files) => files.truncate(handle, bytes))
    return inRust ?? super.truncate(handle, bytes)
  }
  override seek(handle: number, offset: number, whence: number, shared: boolean): number {
    const inRust = this.byRust(handle, (files) => files.seek(handle, offset, whence))
    return inRust ?? super.seek(handle, offset, whence, shared)
  }
  override readdir(handle: number, after: number, each: DirSink): number {
    const inRust = this.byRust(handle, (files) => files.readdir(handle, after, each))
    return inRust ?? super.readdir(handle, after, each)
  }
  /** `undefined` for a file that TypeScript has opened. */
  private byRust(
    handle: number,
    call: (files: PageFilesInRust) => number | undefined,
  ): number | undefined {
    const { inRust } = this
    return inRust?.descriptorOf(handle) && inRust.sure(call(inRust))
  }
  /** Throws why no file can be used any more, when the kernel's tables are broken. */
  mustBeWhole(): void {
    this.inRust?.mustBeWhole()
  }
  /** The base for a relative range must be fixed before the lock can wait. */
  override seekBase(handle: number, whence: number): number {
    const { inRust } = this
    if (!inRust) return super.seekBase(handle, whence)
    if (whence === Whence.SET) return 0
    if (whence === Whence.CUR) return inRust.sure(inRust.seek(handle, 0, whence))
    const seen = inRust.statOpen(handle)
    return typeof seen === "object" ? seen.size : (seen ?? -StoreErrno.BADF)
  }
  /** What was deleted is freed after the call, which knows its answer by then. So what is left at the end is no error. */
  override async reapLater(): Promise<void> {
    const isTooLate = this.lastCalls.waiting(this.w)
    // One step of it. No change is open, so this ends none.
    const free = (): number => this.end()
    let last: number | undefined = 0
    while (this.mayReap && last !== undefined)
      last = await this.lock.whenTaken(free, undefined, () => isTooLate(false))
  }
}
