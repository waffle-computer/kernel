/**
 * What the programs of these tests do with files: a process of a small kernel, with the calls that libc makes. The disk's side is in the
 * same thread, so whoever waits for it lets it work. Handles are above 0 and errors below, and paths begin at the root.
 */
import { programTask } from "../kernel/processes.ts"
import { FdFlag, Open, SetTime } from "../../kernel/abi/wire.ts"
import { Making, type Order } from "../../kernel/core/making.ts"
import { PAGE_BYTES } from "../../memory/wasm-pages.ts"
import type { SharedDisk } from "../../store/disk/disk.ts"
import { putNs, TIME_NOW } from "../../store/time.ts"
import { AT_CWD, Callers, type Seen } from "../kernel/callers.ts"
import { type InWorld, Program } from "../kernel/compare/program.ts"
import { Access, F } from "../../kernel/tables/layout.ts"
import { FIRST_PROCESS_LOAD, type KernelLayout } from "../../kernel/tables/memory.ts"
import { FOLLOW } from "../../kernel/abi/file-calls.ts"
import type { PageLoader } from "../../store/disk/disk-loads.ts"
import { HandleField } from "../kernel/core.ts"
import {
  Head,
  LOAD_HASH,
  LOAD_LIST,
  LOAD_TABLE,
  LOAD_NAMES,
  LOAD_ROOM,
  LoadField,
  LoadState,
} from "../../kernel/tables/store.ts"
import {
  OpenFlag,
  Errno as StoreErrno,
  type Stat as StoreStat,
  Time,
} from "../../kernel/tables/files.ts"
import type { Task } from "../../kernel/worker/task/task.ts"
import type { World } from "../kernel/world.ts"

/** Leave the first Wasm page for arguments and results. */
const MOST_BYTES = 69 * PAGE_BYTES
/** struct statfs, in bytes. */
const STATFS = { BYTES: 88, BLOCKS: 8, FREE: 16, AVAILABLE: 24 } as const
/** What the store's flags are for libc. */
const HOW = [
  [OpenFlag.CREAT, Open.CREAT],
  [OpenFlag.DIRECTORY, Open.DIRECTORY],
  [OpenFlag.EXCL, Open.EXCL],
  [OpenFlag.TRUNC, Open.TRUNC],
  [OpenFlag.PATH, Open.PATH],
] as const
const ACCESS = [
  [OpenFlag.READ, Access.Read],
  [OpenFlag.WRITE, Access.Write],
] as const
const translated = (flags: number, table: readonly (readonly [number, number])[]): number =>
  table.reduce((all, [from, to]) => ((flags & from) === 0 ? all : all | to), 0)

function whichTime(time: bigint | undefined, given: SetTime, now: SetTime): number {
  if (time === undefined) return 0
  return time === TIME_NOW ? now : given
}
/** Answers a program as the disk Worker does it. */
type Side = Pick<SharedDisk, "commit" | "loader" | "serveLoads">

export class Programs {
  /** The tables that all of them share. */
  readonly memory: SharedArrayBuffer
  readonly at: KernelLayout
  /** The words of the store in them. */
  readonly w: Int32Array
  /** Runs when one of them waits for a save, also for the room that it makes. */
  onSync: () => number
  /** Brings what one of them needs from the disk. */
  loader: PageLoader | undefined
  private readonly program: Program<InWorld>
  private readonly by: Callers
  private readonly task: Task
  /** `world` has no process yet. Without a `disk` nobody answers when they wait. */
  constructor(
    private readonly world: World,
    private readonly disk?: Side,
  ) {
    const { kernel } = world
    this.at = kernel.at
    this.memory = kernel.memory
    this.w = world.store
    this.onSync = disk ? () => disk.commit() : () => 0
    this.loader = disk?.loader
    this.task = programTask(kernel)
    // Each Worker has its own guest, so another can call while this one waits.
    this.program = new Program<InWorld>(world, false, world.guest.memory, () => this.waits())
    this.by = new Callers(world, this.program)
    this.by.umask(this.task, 0)
    // This is what `sync` takes, and no other file gets the number 0.
    this.open("/", OpenFlag.READ | OpenFlag.DIRECTORY, 0)
  }

  private waits(): void {
    const { w } = this
    const load = Head.LOADS + (FIRST_PROCESS_LOAD + this.task.slot) * LoadField.WORDS
    if (Atomics.load(w, load + LoadField.STATE) === LoadState.ASKED) return this.onLoad(load)
    const want = Atomics.load(w, Head.SYNC_WANT)
    if (want === Atomics.load(w, Head.SYNC_DONE)) throw new Error("nobody can end this wait")
    const errno = this.onSync()
    if (Atomics.load(w, Head.SYNC_DONE) - want >= 0) return
    Atomics.store(w, Head.SYNC_ERRNO, 0 - errno)
    Atomics.store(w, Head.SYNC_DONE, want)
  }
  /** The disk Worker can serve this request itself, or we can pass it to the loader here. */
  onLoad = (load: number): void => {
    const { w } = this
    const [row, first] = [w[load + LoadField.INODE]!, w[load + LoadField.FIRST]!]
    if (first === LOAD_HASH || first === LOAD_TABLE || first === LOAD_LIST) {
      if (this.disk && this.loader === this.disk.loader) {
        this.disk.serveLoads()
        return
      }
    }
    // A commit inside bring can serve other requests. It must not take this one again.
    Atomics.store(w, load + LoadField.STATE, LoadState.NONE)
    w[load + LoadField.ERRNO] = this.bring(row, first, w[load + LoadField.COUNT]!)
    Atomics.store(w, load + LoadField.STATE, LoadState.DONE)
  }
  /** 0, or a negative errno. */
  private bring(row: number, first: number, count: number): number {
    const { loader } = this
    if (first === LOAD_ROOM) return loader?.room ? loader.room(count) : this.onSync()
    if (!loader) return -StoreErrno.IO
    return first === LOAD_NAMES ? loader.names(row) : loader.load(row, first, count)
  }

  open(path: string, flags: number, mode: number): number {
    const isFollowed = (flags & OpenFlag.NOFOLLOW) === 0
    const intent = (flags & OpenFlag.WRITE) === 0 ? 0 : Open.WRITE_INTENT
    const how = translated(flags, HOW) | intent
    const more = (flags & OpenFlag.APPEND) === 0 ? 0 : FdFlag.APPEND
    const access = translated(flags, ACCESS)
    return this.by.open(this.task, AT_CWD, path, isFollowed, how, access, more, mode)
  }
  close(handle: number): number {
    return this.by.close(this.task, handle)
  }
  /** As libc goes on after a call that has moved only a part. */
  private moves(
    name: "fd_pread" | "fd_pwrite",
    handle: number,
    length: number,
    position: number,
    piece: (from: number, count: number) => Uint8Array,
    moved: (from: number) => void,
  ): number {
    const { memory } = this.program
    const pages = 1 + Math.ceil(Math.min(length, MOST_BYTES) / PAGE_BYTES)
    const extra = pages - memory.buffer.byteLength / PAGE_BYTES
    if (extra > 0) memory.grow(extra)
    for (let done = 0; ;) {
      const bytes = piece(done, Math.min(MOST_BYTES, length - done))
      const list = this.program.pieceOf(bytes)
      const errno = this.by.call(this.task, name, handle, list, position + done)
      if (errno < 0) return done || errno
      const count = this.program.word()
      if (count > bytes.length || count < 0)
        throw new RangeError(`${name} moved ${count} of ${bytes.length} bytes`)
      moved(done)
      done += count
      if (done === length || count < bytes.length) return done
    }
  }
  read(handle: number, into: Uint8Array, position: number): number {
    const room = (_: number, count: number): Uint8Array => new Uint8Array(count)
    const take = (from: number): void => into.set(this.program.moved(), from)
    return this.moves("fd_pread", handle, into.length, position, room, take)
  }
  write(handle: number, from: Uint8Array, position: number): number {
    const piece = (at: number, count: number): Uint8Array => from.subarray(at, at + count)
    return this.moves("fd_pwrite", handle, from.length, position, piece, () => {})
  }
  truncate(handle: number, size: number): number {
    return this.by.truncate(this.task, handle, size)
  }
  size(handle: number): number {
    const seen = this.by.fstat(this.task, handle)
    return typeof seen === "number" ? seen : seen.size
  }
  /** The file's row in the tables. */
  inoOf(handle: number): number {
    const { kernel } = this.world
    const opened = kernel.fileWord(kernel.file(this.task.slot, handle), F.Target)
    return this.w[this.at.handle + opened * HandleField.WORDS + HandleField.INODE]!
  }
  fstat(handle: number, out: StoreStat): number {
    return this.fill(out, this.by.fstat(this.task, handle))
  }
  utimes(handle: number, atime: bigint | undefined, mtime: bigint | undefined): number {
    const which =
      whichTime(atime, SetTime.ATIME, SetTime.ATIME_NOW) |
      whichTime(mtime, SetTime.MTIME, SetTime.MTIME_NOW)
    const given = [handle, atime ?? 0n, mtime ?? 0n, which] as const
    return this.by.call(this.task, "fd_filestat_set_times", ...given)
  }
  /** Goes on behind `cookie`. `sink` says whether it wants more. */
  readdir(
    handle: number,
    cookie: number,
    sink: (name: string, ino: number, type: number, cookie: number) => boolean,
  ): number {
    const found = this.by.list(this.task, handle, cookie)
    if (typeof found === "number") return found
    found.every((entry) => sink(entry.name, entry.ino, entry.type, entry.cookie))
    return 0
  }

  /** What only the tables say of a file stays as it is in `out`, except for its row. */
  private fill(out: StoreStat, seen: Seen | number): number {
    if (typeof seen === "number") return seen
    const { ino, type, nlink, size, mode, uid, gid } = seen
    Object.assign(out, { ino, type, nlink, size, mode, uid, gid, row: this.world.rowOf(seen) })
    for (const [i, at] of [Time.ACCESSED, Time.MODIFIED, Time.CHANGED].entries())
      putNs(out.times, at, seen.times[i]!)
    return 0
  }
  /** `from` is a directory that is open, for a path that begins without a slash. */
  stat(path: string, follow: boolean, out: StoreStat, from = AT_CWD): number {
    return this.fill(out, this.by.stat(this.task, from, path, follow))
  }
  readlink(path: string): string | number {
    return this.by.readlink(this.task, AT_CWD, path)
  }
  mkdir(path: string, mode: number, from = AT_CWD): number {
    return this.by.mkdir(this.task, from, path, mode)
  }
  rmdir(path: string): number {
    return this.by.rmdir(this.task, AT_CWD, path)
  }
  unlink(path: string): number {
    return this.by.unlink(this.task, AT_CWD, path)
  }
  link(path: string, name: string): number {
    return this.by.link(this.task, AT_CWD, path, false, AT_CWD, name)
  }
  symlink(target: string, path: string): number {
    return this.by.symlink(this.task, target, AT_CWD, path)
  }
  rename(path: string, name: string, to = AT_CWD): number {
    return this.by.rename(this.task, AT_CWD, path, to, name)
  }
  chmod(path: string, mode: number): number {
    return this.by.chmod(this.task, AT_CWD, path, mode)
  }
  /**
   * What the page makes when a system begins. Answers 0, or the errno of the first one that isn't made. A list can't wait for the disk
   * here, so the names that it needs come before.
   */
  make(...orders: readonly Order[]): number {
    for (const { path } of orders) this.by.stat(this.task, AT_CWD, path, false)
    for (const order of orders) {
      const errno = this.world.tryMaking(order)
      if (errno !== 0) return errno
    }
    return 0
  }
  /** No program can do this yet, but the page. */
  chown(path: string, uid: number, gid: number): number {
    return this.make({ kind: Making.ATTRIBUTES, path, owner: { uid, gid } })
  }

  /** Blocks free on the volume of the open root directory. */
  freeBlocks(): number {
    const errno = this.by.call(this.task, "fd_statfs", 0, STATFS.BYTES)
    if (errno !== 0) throw new Error(`fstatfs: ${errno}`)
    const view = new DataView(this.program.memory.buffer, this.program.out)
    return Number(view.getBigUint64(STATFS.FREE, true))
  }
  /** What programs hear of the volume in which this is, in blocks. */
  room(path: string): Readonly<Record<"blocks" | "free" | "available", number>> {
    const errno = this.by.call(this.task, "path_statfs", AT_CWD, FOLLOW, path, STATFS.BYTES)
    if (errno !== 0) throw new Error(`statfs of ${path}: ${errno}`)
    const view = new DataView(this.program.memory.buffer, this.program.out)
    const at = (field: number): number => Number(view.getBigUint64(field, true))
    return {
      blocks: at(STATFS.BLOCKS),
      free: at(STATFS.FREE),
      available: at(STATFS.AVAILABLE),
    }
  }
  sync(): number {
    return this.by.call(this.task, "fd_sync", 0)
  }
  /** The disk has to save all that was done until now. What it gives is for `waitSync`. */
  askSync(): number {
    const { w } = this
    const ticket = Atomics.add(w, Head.SYNC_WANT, 1) + 1
    Atomics.store(w, Head.DISK_IDLE, 0)
    Atomics.add(w, Head.DISK_WAKE, 1)
    Atomics.notify(w, Head.DISK_WAKE)
    return ticket
  }
  waitSync(ticket: number): number {
    const { w } = this
    const isOver = w[Head.DISK_GONE] !== 0 || w[Head.SYNC_DONE]! - ticket >= 0
    if (!isOver) throw new Error("nobody can end this wait")
    return 0 - w[Head.SYNC_ERRNO]!
  }
}
