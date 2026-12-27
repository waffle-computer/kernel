/** The page's calls to the file store in Rust, as root unless they are for another process of the page. */
import { BLOCK } from "../abi/calls.ts"
import { Access, rightsOfAccess } from "../abi/wire.ts"
import { FileSystem } from "../core-ts/combined/devices.ts"
import { FOLLOW, STAT_BYTES, StatHas } from "../core-ts/combined/core/five.ts"
import { Errno, USER } from "../core-ts/combined/kernel/layout.ts"
import {
  Errno as StoreErrno,
  FileType,
  newStat,
  OpenFlag,
  ROOT_INO,
  type Stat,
} from "../core-ts/files/src/store.ts"
import type { Filling } from "../core-ts/combined/unfinished.ts"
import { AREA } from "./area.ts"
import type { Contents } from "./host-calls.ts"
import {
  AS_ITSELF,
  type Beside,
  FROM_ROOT,
  PAGE_ITSELF,
  type PageCalls,
  type PageCore,
} from "./page.ts"
import type { Facts } from "./facts-in-rust.ts"
import { FactsText } from "./facts.ts"
import { ActsAs, PageErrno, PathHow } from "./shared-numbers.ts"

/** What a program learns about a file. It gets three times, and not the one of the contents. */
export type FileFacts = Pick<
  Stat,
  "ino" | "volume" | "type" | "mode" | "uid" | "gid" | "nlink" | "size" | "times"
>
/** Where `path_filestat_ext` puts them, in bytes. */
const At = {
  VOLUME: 0,
  INO: 8,
  TYPE: 16,
  LINKS: 24,
  SIZE: 32,
  TIMES: 40,
  HAS: 64,
  MODE: 68,
  UID: 72,
  GID: 76,
} as const
/** What `path_open` takes. The store has the others for itself. */
const FOR_PROGRAMS = OpenFlag.CREAT | OpenFlag.DIRECTORY | OpenFlag.EXCL | OpenFlag.TRUNC
const TIME_WORDS = 6
const WORD_BYTES = 4
/** Where a list of pieces is, behind the count that the call answers. */
const LIST_AT = 16
/** An entry of a directory as `fd_readdir` gives it, in bytes: where the next one is found, then these. */
const Entry = { INO: 8, LENGTH: 16, TYPE: 20, NAME: 24 } as const
/** What was seen is no longer there, so the page looks again. */
export const orAgain = (errno: number): number =>
  errno === -Errno.AGAIN || errno === -Errno.NOENT ? BLOCK : errno
interface Look {
  /** The row of the directory where the path begins, also when it is a whole one. Usually the root of everything. */
  readonly from?: number
  /** Also behind a link that has the last name. */
  readonly isFollowed?: boolean
  /** Bits of `PathHow` instead. */
  readonly how?: number
  readonly wants?: FactsText
}
/** A file, and the text of a link. */
export interface Seen {
  readonly stat: Stat
  readonly text: string
}
interface HowToFind {
  /** As in `stat`. */
  readonly from: number
  readonly isFollowed: boolean
  /** Also what stands for contents that are elsewhere. That takes one more look. */
  readonly isWhole: boolean
}
const whileAs = (seen: Stat | undefined): Beside =>
  seen ? { acts: ActsAs.Itself, expected: seen, unchanged: seen } : AS_ITSELF

export class FilesInRust {
  /** For whom the last change was made: root or the programs' user. */
  uid = 0
  /** The descriptors of the files that are open through this, by their handles. */
  private readonly opened = new Map<number, number>()

  constructor(
    protected readonly core: PageCore,
    private readonly slot: number = PAGE_ITSELF,
  ) {}

  /**
   * As `Files.stat`, with a path from the root or from a directory that somebody has open. `undefined` when TypeScript has to make
   * the call, with nothing changed.
   */
  stat(path: string, follow: boolean, into: FileFacts, from?: number): number | undefined {
    const { core, slot } = this
    const bytes = core.putPath(path)
    const flags = follow ? FOLLOW : 0
    const errno = core.make(
      slot,
      ({ runtime_fs }) =>
        runtime_fs.path_filestat_ext(FROM_ROOT, flags, core.path, bytes, core.answer, STAT_BYTES),
      { acts: ActsAs.Itself, from },
    )
    if (errno === undefined || errno === BLOCK) return errno
    if (errno === 0) this.tell(into)
    return -errno
  }
  /** The answer of a call here that nothing else can make, see `PageCore.sure`. */
  sure(answer: number | undefined): number {
    return this.core.sure(answer)
  }
  /** What `stat` finds, and what a link says in the same moment. */
  find(path: string, { from, isFollowed, isWhole }: HowToFind): Seen | number | undefined {
    const stat = newStat()
    const errno = this.stat(path, isFollowed, stat, from)
    if (errno !== 0) return errno
    const hasMore = stat.type === FileType.LINK || (isWhole && stat.type === FileType.FILE)
    if (!hasMore) return { stat, text: "" }
    const facts = this.look(path, { from, isFollowed })
    // The rows of `/proc` are none that it could tell of.
    if (facts === undefined || facts === -StoreErrno.XDEV) return this.computed(path, stat, from)
    if (typeof facts === "number") return facts
    return facts.stat ? { stat: facts.stat, text: facts.text } : -Errno.NOENT
  }
  private computed(path: string, stat: Stat, from: number): Seen | number | undefined {
    const text = stat.type === FileType.LINK ? this.readlink(path, from) : ""
    return typeof text === "string" ? { stat, text } : text
  }
  /** What is at a path, and for whom the page may act there, see `PageCore.look`. */
  look(
    path: string,
    { from = ROOT_INO, isFollowed, how, wants }: Look = {},
  ): Facts | number | undefined {
    const rooted = { how: how ?? (isFollowed ? PathHow.FOLLOWED : 0), parent: 0, moved: 0 }
    return this.core.look(this.slot, path, { acts: ActsAs.Itself, from, rooted }, wants)
  }
  /** Takes a name away when it is still the one of this file, and nobody has changed that. Otherwise `BLOCK`, so that the page looks again. */
  unlinkSeen(path: string, stat: Stat): number {
    const asSeen = { acts: ActsAs.Itself, expected: stat, unchanged: stat, changed: stat }
    return orAgain(this.core.sure(this.unlink(path, asSeen)))
  }
  /** All that a file of `/proc` says, or a negative errno. `handle` is what the page has open there, with a look at its rights. */
  textOf(handle: number): Uint8Array<ArrayBuffer> | number | undefined {
    return this.core.ask((core) => core.textOf(handle))
  }

  /**
   * As `Files.open`, and the handle is one as there. It goes back with `close` here. `hasMade` says whether the file is new. The page
   * can have as many files open as any process.
   */
  open(path: string, flags: number, mode: number, beside: Beside): number | undefined {
    const { core } = this
    const bytes = core.putPath(path)
    const follow = flags & OpenFlag.NOFOLLOW ? 0 : FOLLOW
    const access =
      (flags & OpenFlag.READ ? Access.READ : 0) | (flags & OpenFlag.WRITE ? Access.WRITE : 0)
    const how = [
      flags & FOR_PROGRAMS,
      BigInt(rightsOfAccess(access)),
      0n,
      0,
      mode,
      core.answer,
    ] as const
    const errno = this.change(beside, ({ runtime_fs }) =>
      runtime_fs.path_open_mode(FROM_ROOT, follow, core.path, bytes, ...how),
    )
    if (errno !== 0) return errno
    return this.handleOf(core.view.getUint32(core.answer, true))
  }
  private handleOf(fd: number): number {
    const handle = this.core.handleOf(this.slot, fd)
    this.opened.set(handle, fd)
    return handle
  }
  /** As `Files.hold`, for `close` here. TypeScript keeps more than a process can have. */
  hold(row: number, source: Int32Array): number | undefined {
    const kept = this.core.keep(this.slot, row, source)
    if (kept === -Errno.MFILE) return undefined
    return kept === undefined || kept <= 0 ? kept : this.handleOf(kept - 1)
  }
  /** See `PageCore.fill`. */
  fill(filling: Filling, contents: Contents): number | undefined {
    return this.core.fill(this.slot, filling, contents)
  }
  get hasMade(): boolean {
    return this.core.hasMade
  }
  /** See `PageCore.asked`, and `over` for the end of a step that has made calls here. */
  get asked(): number {
    return this.core.asked
  }
  over(): void {
    this.core.over()
  }
  /** `undefined` for a file that TypeScript has opened. */
  close(handle: number): number | undefined {
    const { core, slot, opened } = this
    const fd = opened.get(handle)
    if (fd === undefined) return undefined
    const errno = core.sure(
      core.make(slot, ({ wasi_snapshot_preview1: wasi }) => wasi.fd_close(fd)),
    )
    if (errno === BLOCK) return BLOCK
    opened.delete(handle)
    return errno === 0 ? 0 : -Math.abs(errno)
  }

  /** What an open file is. `undefined` for one that TypeScript has opened. */
  statOpen(handle: number): Stat | number | undefined {
    const { core, slot } = this
    const fd = this.opened.get(handle)
    if (fd === undefined) return undefined
    const facts = core.lookAtOpen(slot, fd)
    if (typeof facts === "object") return facts.stat ?? -Errno.NOENT
    // Only a program's call tells of a file in `/proc`.
    if (facts !== -StoreErrno.XDEV) return core.sure(facts)
    const stat = newStat()
    const errno = this.ended(AS_ITSELF, ({ runtime_fs }) =>
      runtime_fs.fd_filestat_ext(fd, core.answer, STAT_BYTES),
    )
    if (errno !== 0) return core.sure(errno)
    this.tell(stat)
    return stat
  }
  /** Where an open directory is now, also one of `/proc`. */
  pathOf(handle: number): string | number {
    const { core, slot } = this
    const fd = this.opened.get(handle)
    if (fd === undefined) return -Errno.BADF
    const facts = core.lookAtOpen(slot, fd, FactsText.PATH)
    return typeof facts === "object" ? facts.text : core.sure(facts)
  }

  /** As `Files.read`, for a handle of `open` here. It may bring less than there is, but not nothing. */
  read(handle: number, into: Uint8Array, place: number): number | undefined {
    const fd = this.opened.get(handle)
    return fd === undefined ? undefined : this.core.read(this.slot, fd, into, place)
  }
  /**
   * As `Files.write`, for a handle of `open` here. What it answers for has become part of the file in one change. That is all, up
   * to 4 MiB, unless few pages are left. With `seen` only while the file is still as it was then.
   */
  write(handle: number, from: Uint8Array, place: number, seen?: Stat): number | undefined {
    const { core, slot } = this
    const fd = this.opened.get(handle)
    if (fd === undefined) return undefined
    const beside = whileAs(seen)
    if (from.length > AREA.STAGE_BYTES) {
      const count = core.writeLong(slot, fd, from, place, beside)
      if (count !== undefined) return count
    }
    const part = from.subarray(0, AREA.STAGE_BYTES)
    const list = core.answer + LIST_AT
    core.bytes.set(part, core.data)
    core.view.setUint32(list, core.data, true)
    core.view.setUint32(list + WORD_BYTES, part.length, true)
    return this.counted(beside, ({ wasi_snapshot_preview1: wasi }) =>
      wasi.fd_pwrite(fd, list, 1, BigInt(place), core.answer),
    )
  }
  /** As `Files.truncate`, for a handle of `open` here. With `seen` only while the file is still as it was then. */
  truncate(handle: number, bytes: number, seen?: Stat): number | undefined {
    const fd = this.opened.get(handle)
    if (fd === undefined) return undefined
    return this.ended(whileAs(seen), ({ wasi_snapshot_preview1: wasi }) =>
      wasi.fd_filestat_set_size(fd, BigInt(bytes)),
    )
  }
  /** As `Files.readdir` from its start, for a handle of `open` here. A FIFO has the type `UNKNOWN`, as programs hear it. */
  readdir(
    handle: number,
    each: (name: string, ino: number, type: number) => void,
  ): number | undefined {
    const { core } = this
    const fd = this.opened.get(handle)
    if (fd === undefined) return undefined
    for (let cookie = 0n; ;) {
      const count = this.counted(AS_ITSELF, ({ wasi_snapshot_preview1: wasi }) =>
        wasi.fd_readdir(fd, core.data, AREA.STAGE_BYTES, cookie, core.answer),
      )
      if (count === undefined || count < 0) return count
      cookie = this.listed(count, each) ?? cookie
      if (count < AREA.STAGE_BYTES) return 0
    }
  }
  /** Tells of the whole entries, and answers where the next one is found. */
  private listed(
    bytes: number,
    each: (name: string, ino: number, type: number) => void,
  ): bigint | undefined {
    const { view, data } = this.core
    let next: bigint | undefined
    for (let at = 0; at + Entry.NAME <= bytes;) {
      const from = data + at
      const length = view.getUint32(from + Entry.LENGTH, true)
      at += Entry.NAME + length
      if (at > bytes) break
      const name = this.textAt(from + Entry.NAME, length)
      each(
        name,
        Number(view.getBigUint64(from + Entry.INO, true)),
        view.getUint8(from + Entry.TYPE),
      )
      next = view.getBigUint64(from, true)
    }
    return next
  }
  /** As `Files.readlink`, with a path as `stat`. */
  readlink(path: string, from?: number): string | number | undefined {
    const { core } = this
    const bytes = core.putPath(path)
    const count = this.counted({ acts: ActsAs.Itself, from }, ({ wasi_snapshot_preview1: wasi }) =>
      wasi.path_readlink(FROM_ROOT, core.path, bytes, core.data, AREA.STAGE_BYTES, core.answer),
    )
    return count === undefined || count < 0 ? count : this.textAt(core.data, count)
  }
  /** Each character is one byte, as everywhere in the store. */
  private textAt(at: number, length: number): string {
    return String.fromCharCode(...this.core.bytes.subarray(at, at + length))
  }

  mkdir(path: string, mode: number, beside: Beside): number | undefined {
    const { core } = this
    const bytes = core.putPath(path)
    return this.change(beside, ({ runtime_fs }) =>
      runtime_fs.path_create_directory_mode(FROM_ROOT, core.path, bytes, mode),
    )
  }
  chmod(path: string, mode: number, beside: Beside): number | undefined {
    const { core } = this
    const bytes = core.putPath(path)
    return this.change(beside, ({ runtime_fs }) =>
      runtime_fs.path_filestat_set_mode(FROM_ROOT, core.path, bytes, FOLLOW, mode),
    )
  }
  unlink(path: string, beside: Beside): number | undefined {
    const { core } = this
    const bytes = core.putPath(path)
    return this.change(beside, ({ wasi_snapshot_preview1: wasi }) =>
      wasi.path_unlink_file(FROM_ROOT, core.path, bytes),
    )
  }
  rmdir(path: string, beside: Beside): number | undefined {
    const { core } = this
    const bytes = core.putPath(path)
    return this.change(beside, ({ wasi_snapshot_preview1: wasi }) =>
      wasi.path_remove_directory(FROM_ROOT, core.path, bytes),
    )
  }
  /** Another name for the file at `path`. A link gets one itself. */
  link(path: string, other: string, beside: Beside): number | undefined {
    const { core } = this
    const bytes = core.putPath(path)
    const otherBytes = core.putPath(other, core.otherPath)
    return this.change(beside, ({ wasi_snapshot_preview1: wasi }) =>
      wasi.path_link(FROM_ROOT, 0, core.path, bytes, FROM_ROOT, core.otherPath, otherBytes),
    )
  }
  /** Makes a link at `path` that says `text`. */
  symlink(text: string, path: string, beside: Beside): number | undefined {
    const { core } = this
    const bytes = core.putPath(path)
    const textBytes = core.putPath(text, core.otherPath)
    return this.change(beside, ({ wasi_snapshot_preview1: wasi }) =>
      wasi.path_symlink(core.otherPath, textBytes, FROM_ROOT, core.path, bytes),
    )
  }
  rename(path: string, other: string, beside: Beside): number | undefined {
    const { core } = this
    const bytes = core.putPath(path)
    const otherBytes = core.putPath(other, core.otherPath)
    return this.change(beside, ({ wasi_snapshot_preview1: wasi }) =>
      wasi.path_rename(FROM_ROOT, core.path, bytes, FROM_ROOT, core.otherPath, otherBytes),
    )
  }
  /**
   * Where the page isn't root, it does the same once more as the programs' user. The first try has changed nothing then. Whoever
   * says that it is root there has seen another path than there is now.
   */
  private change(beside: Beside, call: (calls: PageCalls) => number): number | undefined {
    const { core, slot } = this
    const first = core.make(slot, call, beside)
    const isRefused = first === PageErrno.NOTCAPABLE
    if (isRefused && beside.acts === ActsAs.Itself) return -Errno.AGAIN
    const errno = isRefused ? core.make(slot, call, { ...beside, acts: ActsAs.User }) : first
    this.uid = isRefused || beside.acts === ActsAs.User ? USER : 0
    return errno === undefined || errno === BLOCK ? errno : -errno
  }
  /** 0 or a negative errno. */
  private ended(beside: Beside, call: (calls: PageCalls) => number): number | undefined {
    const errno = this.core.make(this.slot, call, beside)
    return errno === undefined || errno === BLOCK ? errno : -errno
  }
  /** How many bytes the call has moved, or a negative errno. */
  private counted(beside: Beside, call: (calls: PageCalls) => number): number | undefined {
    const { core } = this
    const ended = this.ended(beside, call)
    return ended === 0 ? core.view.getUint32(core.answer, true) : ended
  }
  private tell(into: FileFacts): void {
    const { view, answer } = this.core
    const word = (at: number): number => view.getInt32(answer + at, true)
    into.volume = word(At.VOLUME) - FileSystem.FILES
    into.ino = word(At.INO)
    into.type = word(At.HAS) & StatHas.FIFO ? FileType.FIFO : word(At.TYPE)
    into.nlink = word(At.LINKS)
    into.size = Number(view.getBigInt64(answer + At.SIZE, true))
    into.mode = word(At.MODE)
    into.uid = word(At.UID)
    into.gid = word(At.GID)
    for (let i = 0; i < TIME_WORDS; i++) into.times[i] = word(At.TIMES + i * WORD_BYTES)
  }
}
