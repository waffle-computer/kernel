/** Advisory locks on files, as on Linux: `flock` for an open file, and ranges of bytes for a process or an open file. */
import type { DescriptorLocks, Kernel } from "../../combined/kernel/kernel.ts"
import { F, FileKind, G, isStored, LIST_WORDS, MOST_PROCS, NONE, P, PROC_BASE } from "../../combined/kernel/layout.ts"
import { claim } from "./events.ts"
import { Lock as L, LOCK_BASE, LOCK_LISTS, LOCK_WAIT_BASE, LockWait as Q, MAX_LOCKS } from "./rows.ts"

/** Whose a lock is. The first kind knows only the others of its kind, and the other two know each other. */
export enum LockKind {
  FLOCK = 1,
  PROCESS = 2,
  FILE = 3,
}
/** As in `struct flock` of the C library. */
export enum LockMode {
  READ = 0,
  WRITE = 1,
  NONE = 2,
}
export enum LockErrno {
  AGAIN = 6,
  DEADLK = 16,
  NOLCK = 46,
}
/** The last byte of a range without an end. */
export const NO_END = Number.MAX_SAFE_INTEGER
const HIGH = 2 ** 32
const KIND_SHIFT = 24
/** A change makes at most two rows: the lock itself, and the rest of one that it cuts in two. */
const MOST_NEW = 2

export interface LockRequest {
  readonly kind: LockKind
  readonly inode: number
  readonly mode: LockMode
  readonly start: number
  readonly end: number
}
export interface HeldLock {
  mode: LockMode
  /** -1 for a lock of an open file. */
  pid: number
  start: number
  end: number
}

export class Locks implements DescriptorLocks {
  constructor(readonly kernel: Kernel) {
    kernel.locks = this
  }

  /** Takes, changes or drops a lock. Answers 0, minus an error number, or that it waits. */
  change(slot: number, file: number, request: LockRequest, mayWait: boolean): number {
    return this.kernel.update(() => {
      const owner = this.ownerOf(slot, file, request.kind)
      this.stopWaiting(slot)
      // As on Linux, `flock` gives up the old lock before it asks for the new one, so that two who want more can't wait for each other.
      if (request.kind === LockKind.FLOCK) this.dropOther(owner, request)
      const holder = request.mode === LockMode.NONE ? -1 : this.conflict(owner, request)
      if (holder < 0) return this.put(owner, request)
      if (!mayWait) return -LockErrno.AGAIN
      if (request.kind === LockKind.PROCESS && this.kernel.words[holder + L.Kind] === (LockKind.PROCESS as number)) {
        const blocker = this.kernel.words[holder + L.Owner]!
        if (this.waitsFor(blocker, owner)) return -LockErrno.DEADLK
        this.kernel.set(waitOf(slot) + Q.Pid, owner)
        this.kernel.set(waitOf(slot) + Q.Blocker, blocker)
      }
      return this.kernel.waitOn(slot, listOf(request.inode))
    })
  }
  /** Its call is over, or a handler runs. Others only take this note away. */
  giveUp(slot: number): void {
    if (this.kernel.words[waitOf(slot) + Q.Pid] !== 0) this.kernel.update(() => this.stopWaiting(slot))
  }
  /** The first lock that is in the way, if there is one. */
  test(slot: number, file: number, request: LockRequest, out: HeldLock): boolean {
    return this.kernel.update(() => {
      const { words } = this.kernel
      const row = this.conflict(this.ownerOf(slot, file, request.kind), request)
      if (row < 0) return false
      out.mode = words[row + L.Mode]!
      out.pid = words[row + L.Kind] === (LockKind.PROCESS as number) ? words[row + L.Owner]! : -1
      out.start = this.wide(row + L.Start)
      out.end = this.wide(row + L.End)
      return true
    })
  }

  // The kernel closes something, and there are locks. Both run inside its change.

  /** A process loses its ranges on a file with the first descriptor of it that it closes. */
  descriptorClosed(slot: number, file: number, inode: number): void {
    const pid = this.kernel.words[PROC_BASE + slot * P.WORDS + P.Pid]!
    const place = this.placeOf(file, inode)
    if (this.dropAll((row) => this.isRow(row, LockKind.PROCESS, pid) && this.kernel.words[row + L.Inode] === place)) this.wake(place)
  }
  /** The last descriptor of an open file is gone. */
  closed(file: number, inode: number): void {
    if (this.dropAll((row) => this.isRow(row, LockKind.FLOCK, file) || this.isRow(row, LockKind.FILE, file))) this.wake(this.placeOf(file, inode))
  }
  /**
   * Rust also locks what isn't in the store, such as a pipe, and gives it this number below 0: `LockPlace` in `ground/src/tables/locks.rs`.
   * A kind that tells its files apart itself keeps its own numbers.
   */
  placeOf(file: number, inode: number): number {
    // The page closes a file of the store that no process has open.
    if (file === NONE) return inode
    const kind: FileKind = this.kernel.fileWord(file, F.Kind)
    if (isStored(kind) || this.kernel.types[kind]?.inodeOf) return inode
    return ~(((kind === FileKind.PipeWrite ? FileKind.PipeRead : kind) << KIND_SHIFT) | this.kernel.fileWord(file, F.Target))
  }

  private ownerOf(slot: number, file: number, kind: LockKind): number {
    return kind === LockKind.PROCESS ? this.kernel.proc(this.kernel.homeOf(slot), P.Pid) : file
  }
  private isRow(row: number, kind: LockKind, owner: number): boolean {
    return this.kernel.words[row + L.Kind] === (kind as number) && this.kernel.words[row + L.Owner] === owner
  }
  private *rowsOf(inode: number): Generator<number> {
    const { words } = this.kernel
    let left = words[G.Locks]!
    for (let row = LOCK_BASE; left > 0 && row < LOCK_BASE + MAX_LOCKS * L.WORDS; row += L.WORDS) {
      if (words[row + L.Kind] === 0) continue
      left--
      if (words[row + L.Inode] === inode) yield row
    }
  }
  private conflict(owner: number, { kind, inode, mode, start, end }: LockRequest): number {
    const { words } = this.kernel
    for (const row of this.rowsOf(inode)) {
      const other: LockKind = words[row + L.Kind]!
      if ((other === LockKind.FLOCK) !== (kind === LockKind.FLOCK)) continue
      if (this.isRow(row, kind, owner)) continue
      if (mode !== LockMode.WRITE && words[row + L.Mode] !== (LockMode.WRITE as number)) continue
      if (this.wide(row + L.Start) <= end && start <= this.wide(row + L.End)) return row
    }
    return -1
  }
  /** Whether `pid` waits, by way of any number of others, for `owner`. */
  private waitsFor(pid: number, owner: number): boolean {
    const { words } = this.kernel
    for (let steps = 0; steps < this.kernel.at.processes; steps++) {
      if (pid === owner) return true
      const slot = this.kernel.find(pid)
      if (slot < 0 || words[waitOf(slot) + Q.Pid] !== pid) return false
      pid = words[waitOf(slot) + Q.Blocker]!
    }
    return false
  }
  stopWaiting(slot: number): void {
    if (this.kernel.words[waitOf(slot) + Q.Pid] !== 0) this.kernel.set(waitOf(slot) + Q.Pid, 0)
  }

  /** Puts the lock among those that `owner` has: they are cut where it lies over them, and joined where they are alike. */
  private put(owner: number, request: LockRequest): number {
    const { kind, inode, mode } = request
    let { start, end } = request
    const { words } = this.kernel
    const own = Array.from(this.rowsOf(inode)).filter((row) => this.isRow(row, kind, owner))
    const isCut = own.some((row) => words[row + L.Mode] !== (mode as number) && this.wide(row + L.Start) < start && this.wide(row + L.End) > end)
    if (MAX_LOCKS - words[G.Locks]! < (mode === LockMode.NONE ? Number(isCut) : MOST_NEW)) return -LockErrno.NOLCK
    let isLess = false
    for (const row of own) {
      const from = this.wide(row + L.Start)
      const to = this.wide(row + L.End)
      if (words[row + L.Mode] === (mode as number)) {
        if (to + 1 < start || from > end + 1) continue
        start = Math.min(start, from)
        end = Math.max(end, to)
        this.free(row)
        continue
      }
      if (to < start || from > end) continue
      isLess = true
      if (from < start && to > end) this.add(kind, owner, inode, words[row + L.Mode]!, end + 1, to)
      if (from < start) this.setWide(row + L.End, start - 1)
      else if (to > end) this.setWide(row + L.Start, end + 1)
      else this.free(row)
    }
    if (mode !== LockMode.NONE) this.add(kind, owner, inode, mode, start, end)
    if (isLess) this.wake(inode)
    return 0
  }
  private dropOther(owner: number, { inode, mode }: LockRequest): void {
    if (this.dropAll((row) => this.isRow(row, LockKind.FLOCK, owner) && this.kernel.words[row + L.Mode] !== (mode as number))) this.wake(inode)
  }
  private dropAll(isMeant: (row: number) => boolean): boolean {
    let left = this.kernel.words[G.Locks]!
    const before = left
    for (let row = LOCK_BASE; left > 0 && row < LOCK_BASE + MAX_LOCKS * L.WORDS; row += L.WORDS) {
      if (this.kernel.words[row + L.Kind] === 0) continue
      left--
      if (isMeant(row)) this.free(row)
    }
    return this.kernel.words[G.Locks] !== before
  }
  private add(kind: LockKind, owner: number, inode: number, mode: LockMode, start: number, end: number): void {
    const { kernel } = this
    const row = LOCK_BASE + claim(kernel, LOCK_BASE, L.WORDS, MAX_LOCKS) * L.WORDS
    kernel.set(row + L.Kind, kind)
    // `claim` has noted the whole row, so this is taken back too.
    kernel.words[row + L.Owner] = owner
    kernel.words[row + L.Inode] = inode
    kernel.words[row + L.Mode] = mode
    this.setWide(row + L.Start, start)
    this.setWide(row + L.End, end)
    kernel.set(G.Locks, kernel.words[G.Locks]! + 1)
  }
  private free(row: number): void {
    this.kernel.set(row + L.Kind, 0)
    this.kernel.set(G.Locks, this.kernel.words[G.Locks]! - 1)
  }
  /** Everybody who waits for this file asks again, so until then nobody of them waits for anyone. */
  private wake(inode: number): void {
    const { kernel } = this
    const list = listOf(inode)
    for (let part = 0; part < kernel.at.maskWords; part++)
      for (let mask = kernel.words[list + part]!; mask !== 0; mask &= mask - 1) this.stopWaiting(part * 32 + 31 - Math.clz32(mask & -mask))
    kernel.wakeWaiters(list)
  }
  private wide(at: number): number {
    return (this.kernel.words[at]! >>> 0) + this.kernel.words[at + 1]! * HIGH
  }
  private setWide(at: number, value: number): void {
    this.kernel.set(at, value | 0)
    this.kernel.set(at + 1, Math.floor(value / HIGH))
  }
  audit(): string[] {
    const { words } = this.kernel
    let count = 0
    const wrong: string[] = []
    for (let row = LOCK_BASE; row < LOCK_BASE + MAX_LOCKS * L.WORDS; row += L.WORDS) {
      if (words[row + L.Kind] === 0) continue
      count++
      const isGone = words[row + L.Kind] === (LockKind.PROCESS as number) ? this.kernel.find(words[row + L.Owner]!) < 0 : this.kernel.fileWord(words[row + L.Owner]!, F.Kind) === 0
      if (isGone) wrong.push(`a lock on ${words[row + L.Inode]} is of nobody`)
    }
    if (count !== words[G.Locks]) wrong.push(`${count} locks, ${words[G.Locks]} noted`)
    return wrong
  }
}
const waitOf = (slot: number): number => LOCK_WAIT_BASE + slot * Q.WORDS
const listOf = (inode: number): number => LOCK_WAIT_BASE + MOST_PROCS * Q.WORDS + ((inode >>> 0) % LOCK_LISTS) * LIST_WORDS
