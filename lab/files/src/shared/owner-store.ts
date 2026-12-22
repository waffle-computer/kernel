import { DirSink, Errno, Stat, Store } from "../store.ts"
import { Head, Layout, MAX_WORKERS, PAGE } from "./layout.ts"
import { SharedStore } from "./shared-store.ts"
import { sleep } from "./sleep.ts"

/** A program's lane: control words, then a ring of messages it posts and the owner applies in order. */
const Lane = { POSTED: 0, APPLIED: 1, RESULT: 2, WAITING: 3, WORDS: 16 } as const
const RING_BYTES = 1 << 18
const RING_WORDS = RING_BYTES / 4
export const LANE_BYTES = Lane.WORDS * 4 + RING_BYTES
/** Rung by a program when the owner may be asleep. */
export const Bell = { RINGS: 0, ASLEEP: 1, STOP: 2, WORDS: 16 } as const
const Op = { SKIP: 0, OPEN: 1, CLOSE: 2, WRITE: 3, TRUNCATE: 4, MKDIR: 5, UNLINK: 6, RMDIR: 7, RENAME: 8, LINK: 9, SYMLINK: 10, UTIMES: 11, CHMOD: 12, FLOCK: 13 } as const
/** op, words in all, four numbers, two string lengths, bytes of data */
const HEAD_WORDS = 9
/** Largest piece of a write that is posted at once. */
const PIECE = 1 << 16
const CLIENT_SPINS = 2000

/** The owner Worker takes the lock with a program's number, so the program's own reads need another one. */
const READERS_FROM = MAX_WORKERS / 2

/**
 * Option 2, a program's side. It reads the shared state itself. Changes go to the one Worker that owns the
 * state: those whose answer matters (`open`, `rename`) wait for it, those that cannot fail are only posted.
 * A read waits until everything this program posted has been applied, so it sees its own writes.
 */
export class OwnerStore implements Store {
  private readonly state: SharedStore
  private readonly control: Int32Array
  private readonly words: Int32Array
  private readonly bytes: Uint8Array
  private readonly bell: Int32Array
  roundTrips = 0
  posts = 0

  constructor(memory: SharedArrayBuffer, private readonly at: Layout, owner: number, lane: SharedArrayBuffer, bell: SharedArrayBuffer) {
    this.state = new SharedStore(memory, at, owner, READERS_FROM + owner)
    this.control = new Int32Array(lane, 0, Lane.WORDS)
    this.words = new Int32Array(lane, Lane.WORDS * 4)
    this.bytes = new Uint8Array(lane, Lane.WORDS * 4)
    this.bell = new Int32Array(bell)
  }

  private post(op: number, a: number, b: number, c: number, d: number, text = "", more = "", data?: Uint8Array): void {
    const length = HEAD_WORDS + ((text.length + more.length + (data?.length ?? 0) + 3) >> 2)
    let posted = this.control[Lane.POSTED]!
    const left = RING_WORDS - (posted % RING_WORDS)
    if (left < length) {
      this.waitApplied(posted - RING_WORDS + left)
      this.words[posted % RING_WORDS] = Op.SKIP
      if (left > 1) this.words[(posted % RING_WORDS) + 1] = left
      posted += left
    }
    // Room for the whole message: what is being overwritten must have been applied.
    this.waitApplied(posted + length - RING_WORDS, posted)
    const at = posted % RING_WORDS
    this.words.set([op, length, a, b, c, d, text.length, more.length, data?.length ?? 0], at)
    let to = (at + HEAD_WORDS) * 4
    for (let i = 0; i < text.length; i++) this.bytes[to++] = text.charCodeAt(i)
    for (let i = 0; i < more.length; i++) this.bytes[to++] = more.charCodeAt(i)
    if (data) this.bytes.set(data, to)
    this.publish(posted + length)
    this.posts++
  }
  private publish(posted: number): void {
    Atomics.store(this.control, Lane.POSTED, posted)
    if (Atomics.load(this.bell, Bell.ASLEEP) === 0) return
    Atomics.add(this.bell, Bell.RINGS, 1)
    Atomics.notify(this.bell, Bell.RINGS)
  }

  private waitApplied(target: number, skipped = 0): void {
    const c = this.control
    if (skipped !== 0 && Atomics.load(c, Lane.POSTED) !== skipped) this.publish(skipped)
    for (let i = 0; i < CLIENT_SPINS; i++) if (Atomics.load(c, Lane.APPLIED) >= target) return
    for (;;) {
      const applied = Atomics.load(c, Lane.APPLIED)
      if (applied >= target) return
      Atomics.store(c, Lane.WAITING, 1)
      if (Atomics.load(c, Lane.APPLIED) === applied) sleep(c, Lane.APPLIED, applied, 50)
      Atomics.store(c, Lane.WAITING, 0)
    }
  }
  /** Everything this program changed so far can be seen by everyone. */
  private settle(): void {
    this.waitApplied(this.control[Lane.POSTED]!)
  }
  private call(op: number, a: number, b: number, c: number, d: number, text = "", more = ""): number {
    this.post(op, a, b, c, d, text, more)
    this.settle()
    this.roundTrips++
    return this.control[Lane.RESULT]!
  }

  open(dir: number, path: string, flags: number, mode: number): number { return this.call(Op.OPEN, dir, flags, mode, 0, path) }
  close(handle: number): number { this.post(Op.CLOSE, handle, 0, 0, 0); return 0 }
  write(handle: number, from: Uint8Array, position: number): number {
    // Posting promises success, so there must be room for it. A late ENOSPC would need fsync to report it.
    if (Atomics.load(this.state.w, Head.PAGES_LEFT) * PAGE < from.length + (RING_BYTES << 1)) return -Errno.NOSPC
    for (let done = 0; done < from.length; done += PIECE) this.post(Op.WRITE, handle, position < 0 ? -1 : position + done, 0, 0, "", "", from.subarray(done, done + PIECE))
    return from.length
  }
  truncate(handle: number, size: number): number { return this.call(Op.TRUNCATE, handle, size, 0, 0) }
  mkdir(dir: number, path: string, mode: number): number { return this.call(Op.MKDIR, dir, mode, 0, 0, path) }
  unlink(dir: number, path: string): number { return this.call(Op.UNLINK, dir, 0, 0, 0, path) }
  rmdir(dir: number, path: string): number { return this.call(Op.RMDIR, dir, 0, 0, 0, path) }
  rename(fromDir: number, from: string, toDir: number, to: string): number { return this.call(Op.RENAME, fromDir, toDir, 0, 0, from, to) }
  link(fromDir: number, from: string, toDir: number, to: string): number { return this.call(Op.LINK, fromDir, toDir, 0, 0, from, to) }
  symlink(target: string, dir: number, path: string): number { return this.call(Op.SYMLINK, dir, 0, 0, 0, target, path) }
  chmod(dir: number, path: string, mode: number): number { return this.call(Op.CHMOD, dir, mode, 0, 0, path) }
  flock(handle: number, kind: number): number { return this.call(Op.FLOCK, handle, kind, 0, 0) }
  /** Whole milliseconds, which is all the lab's programs set. */
  utimes(handle: number, atime: bigint | undefined, mtime: bigint | undefined): number { return this.call(Op.UTIMES, handle, 0, 0, 0, `${atime ?? ""}`, `${mtime ?? ""}`) }

  read(handle: number, into: Uint8Array, position: number): number { this.settle(); return this.state.read(handle, into, position) }
  size(handle: number): number { this.settle(); return this.state.size(handle) }
  stat(dir: number, path: string, follow: boolean, out: Stat): number { this.settle(); return this.state.stat(dir, path, follow, out) }
  fstat(handle: number, out: Stat): number { this.settle(); return this.state.fstat(handle, out) }
  inoOf(handle: number): number { return this.state.inoOf(handle) }
  readdir(handle: number, cookie: number, sink: DirSink): number { this.settle(); return this.state.readdir(handle, cookie, sink) }
  readlink(dir: number, path: string): string | number { this.settle(); return this.state.readlink(dir, path) }
  sync(): number { this.settle(); return 0 }
}

/** The owner's side: apply what the lanes hold, in each lane's order, until told to stop. */
export function runOwner(memory: SharedArrayBuffer, at: Layout, lanes: readonly { lane: SharedArrayBuffer; owner: number }[], bell: SharedArrayBuffer, spinMs: number): void {
  const rings = lanes.map(({ lane, owner }) => ({ control: new Int32Array(lane, 0, Lane.WORDS), words: new Int32Array(lane, Lane.WORDS * 4), bytes: new Uint8Array(lane, Lane.WORDS * 4), store: new SharedStore(memory, at, owner) }))
  const b = new Int32Array(bell)
  let busyUntil = 0
  while (Atomics.load(b, Bell.STOP) === 0) {
    const rung = Atomics.load(b, Bell.RINGS)
    let worked = false
    for (const ring of rings) while (step(ring)) worked = true
    if (worked) {
      busyUntil = performance.now() + spinMs
      continue
    }
    if (spinMs > 0 && performance.now() < busyUntil) continue
    Atomics.store(b, Bell.ASLEEP, 1)
    // A post that came before ASLEEP was set rang no bell: look once more.
    if (rings.every(({ control }) => Atomics.load(control, Lane.POSTED) === control[Lane.APPLIED])) sleep(b, Bell.RINGS, rung, 100)
    Atomics.store(b, Bell.ASLEEP, 0)
  }
}
interface Ring { control: Int32Array; words: Int32Array; bytes: Uint8Array; store: SharedStore }

function step({ control, words, bytes, store }: Ring): boolean {
  const applied = control[Lane.APPLIED]!
  if (Atomics.load(control, Lane.POSTED) === applied) return false
  const at = applied % RING_WORDS
  const op = words[at]!
  const length = op === Op.SKIP ? RING_WORDS - at : words[at + 1]!
  if (op !== Op.SKIP) control[Lane.RESULT] = apply(store, op, words, bytes, at)
  Atomics.store(control, Lane.APPLIED, applied + length)
  if (Atomics.load(control, Lane.WAITING) === 1) Atomics.notify(control, Lane.APPLIED)
  return true
}
function text(bytes: Uint8Array, at: number, length: number): string {
  let out = ""
  for (let i = at; i < at + length; i++) out += String.fromCharCode(bytes[i]!)
  return out
}
function apply(store: SharedStore, op: number, w: Int32Array, bytes: Uint8Array, at: number): number {
  const a = w[at + 2]!
  const b = w[at + 3]!
  const c = w[at + 4]!
  const from = (at + HEAD_WORDS) * 4
  const first = text(bytes, from, w[at + 6]!)
  const second = text(bytes, from + w[at + 6]!, w[at + 7]!)
  switch (op) {
    case Op.OPEN: return store.open(a, first, b, c)
    case Op.CLOSE: return store.close(a)
    case Op.WRITE: return store.write(a, bytes.subarray(from, from + w[at + 8]!), b)
    case Op.TRUNCATE: return store.truncate(a, b)
    case Op.MKDIR: return store.mkdir(a, first, b)
    case Op.UNLINK: return store.unlink(a, first)
    case Op.RMDIR: return store.rmdir(a, first)
    case Op.RENAME: return store.rename(a, first, b, second)
    case Op.LINK: return store.link(a, first, b, second)
    case Op.SYMLINK: return store.symlink(first, a, second)
    case Op.UTIMES: return store.utimes(a, first ? BigInt(first) : undefined, second ? BigInt(second) : undefined)
    case Op.CHMOD: return store.chmod(a, first, b)
    case Op.FLOCK: return store.flock(a, b)
    default: return -Errno.INVAL
  }
}
