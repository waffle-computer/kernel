/** The files as the page uses them. It waits for the lock and for the disk in its own way. */
import { Whence } from "../abi/wire.ts"
import type { DirSink, PageFilesInRust } from "../core.ts"
import { DiskState, Durable, FIRST_VOLUME, Head } from "../tables/store.ts"
import { Errno, type Stat } from "../tables/files.ts"
import type { KernelLayout } from "../tables/memory.ts"
import type { SharedLock } from "../tables/shared-lock.ts"
import type { LastCalls } from "./own/last-calls.ts"
import { PageTurns } from "./own/page-turns.ts"

const DISK_PRESENT = 0

/** Open handles belong to the page's processes. Only the core can operate on them. */
export class PageFiles {
  readonly memory: SharedArrayBuffer
  readonly lock: SharedLock
  readonly w: Int32Array
  readonly at: KernelLayout
  private readonly turns: PageTurns

  constructor(
    readonly inRust: PageFilesInRust,
    readonly lastCalls: LastCalls,
  ) {
    this.memory = inRust.rows.memory
    this.lock = inRust.lock
    this.w = inRust.rows.w
    this.at = inRust.rows.at
    this.turns = new PageTurns(inRust, this)
  }

  patient(work: () => number): Promise<number> {
    return this.turns.run(work)
  }

  get isLost(): boolean {
    return Atomics.load(this.w, Head.DISK_GONE) !== DISK_PRESENT
  }
  get isDurable(): boolean {
    return this.w[Head.DURABLE] === Durable.DISK
  }
  /** Whether pages of this volume leave memory with a save. Only then it is known how much room deleted files have left. */
  isSaved(volume: number): boolean {
    return volume === FIRST_VOLUME && this.w[Head.DURABLE] !== Durable.NO
  }
  askSync(): number {
    const { w } = this
    const ticket = Atomics.add(w, Head.SYNC_WANT, 1) + 1
    Atomics.store(w, Head.DISK_IDLE, DiskState.AWAKE)
    Atomics.add(w, Head.DISK_WAKE, 1)
    Atomics.notify(w, Head.DISK_WAKE)
    return ticket
  }

  inoOf(handle: number): number {
    return this.inRust.rows.rowOf(handle)
  }
  identityOf(row: number): number {
    return this.inRust.rows.identityOf(row)
  }
  isComputed(row: number): boolean {
    return this.inRust.rows.isComputed(row)
  }
  isElsewhere(row: number): boolean {
    return this.inRust.rows.sourceSlot(row) !== 0
  }

  /** A handle keeps the row. Only a positive hint needs a consistent look at the source. */
  sourceOfOpen(handle: number): Int32Array | number | undefined {
    const row = this.inoOf(handle)
    if (row < 0) return row
    if (!this.isElsewhere(row)) return undefined
    const seen = this.inRust.statOpen(handle)
    if (typeof seen !== "object") return seen ?? -Errno.BADF
    return seen.aux === 0 ? undefined : seen.source
  }

  /** The row may have changed since the search. Only hold decides whether this source is still pending. */
  holdPending(row: number): number {
    const source = this.inRust.rows.candidate(row)
    return source ? this.hold(row, source) : 0
  }
  fillContents(row: number, source: Int32Array, bytes: Uint8Array): number {
    return this.turns.parts(row, source, bytes)()
  }
  bring(row: number, source: Int32Array, bytes: Uint8Array, signal?: AbortSignal): Promise<number> {
    return this.patient(this.turns.parts(row, source, bytes, signal))
  }
  hold(ino: number, source: Int32Array): number {
    return this.inRust.sure(this.inRust.hold(ino, source))
  }
  close(handle: number): number {
    return this.inRust.close(handle) ?? -Errno.BADF
  }
  fstat(handle: number, into: Stat): number {
    const seen = this.inRust.statOpen(handle)
    if (typeof seen !== "object") return seen ?? -Errno.BADF
    Object.assign(into, seen)
    return 0
  }
  readNext(handle: number, into: Uint8Array): number {
    return this.inRust.sure(this.inRust.readNext(handle, into))
  }
  read(handle: number, into: Uint8Array, place: number): number {
    return this.inRust.sure(this.inRust.read(handle, into, place))
  }
  writeNext(handle: number, from: Uint8Array, to?: number): number {
    return this.inRust.sure(this.inRust.write(handle, from, to))
  }
  truncate(handle: number, bytes: number): number {
    return this.inRust.sure(this.inRust.truncate(handle, bytes))
  }
  seek(handle: number, offset: number, whence: number): number {
    return this.inRust.sure(this.inRust.seek(handle, offset, whence))
  }
  readdir(handle: number, after: number, each: DirSink): number {
    return this.inRust.sure(this.inRust.readdir(handle, after, each))
  }
  mustBeWhole(): void {
    this.inRust.mustBeWhole()
  }
  /** The base for a relative range must be fixed before the lock can wait. */
  seekBase(handle: number, whence: number): number {
    if (whence === Whence.SET) return 0
    if (whence === Whence.CUR) return this.seek(handle, 0, whence)
    const seen = this.inRust.statOpen(handle)
    return typeof seen === "object" ? seen.size : (seen ?? -Errno.BADF)
  }

  /** The change is already committed. Leave any remaining work to recovery if shutdown cannot get the lock. */
  async reapLater(): Promise<void> {
    if (!this.w[Head.DYING]) return
    const isTooLate = this.lastCalls.waiting(this.w)
    const free = (): boolean => this.inRust.reapStep()
    while (await this.lock.whenFree(free, undefined, () => isTooLate(false))) {}
  }
}
