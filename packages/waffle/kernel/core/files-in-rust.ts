/** The page's calls to the file store in Rust, as root unless they are for another process of the page. */
import { BLOCK } from "../abi/calls.ts"
import { Access, FdFlag, rightsOfAccess, SetTime, Whence } from "../abi/wire.ts"
import { FileSystem, FOLLOW, STAT_BYTES, StatHas } from "../abi/file-calls.ts"
import { Errno, USER } from "../tables/layout.ts"
import {
  Errno as StoreErrno,
  FileType,
  newStat,
  OpenFlag,
  ROOT_INO,
  type Stat,
} from "../tables/files.ts"
import type { Awaited } from "../tables/page-wait.ts"
import { type Layout, PAGE, WRITE_PAGES } from "../tables/store.ts"
import type { Filling } from "../worker/task/unfinished.ts"
import { AREA } from "./area.ts"
import type { Contents } from "./host-calls.ts"
import type { PartPause } from "../shared-memory/files/contract.ts"
import {
  AS_ITSELF,
  AT_POSITION,
  type Beside,
  FROM_ROOT,
  PAGE_ITSELF,
  type PageCalls,
  type PageCore,
} from "./page.ts"
import type { Facts } from "./facts-in-rust.ts"
import { FactsText } from "./facts.ts"
import { ActsAs, PageErrno, PathHow } from "./shared-numbers.ts"
import { Memfd, MEMFD_NAME_MAX } from "../tables/regions.ts"

/** What a program learns about a file. It gets three times, and not the one of the contents. */
export type FileFacts = Pick<
  Stat,
  "ino" | "volume" | "type" | "mode" | "uid" | "gid" | "nlink" | "size" | "times"
>
/** Receives directory entries. Returns false when it is full: that entry is offered again. */
export type DirSink = (name: string, ino: number, type: number, cookie: number) => boolean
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
const FOR_PROGRAMS =
  OpenFlag.CREAT | OpenFlag.DIRECTORY | OpenFlag.EXCL | OpenFlag.TRUNC | OpenFlag.PATH
const TIME_WORDS = 6
const WORD_BYTES = 4
/** An entry of a directory as `fd_readdir` gives it, in bytes: where the next one is found, then these. */
const Entry = { INO: 8, LENGTH: 16, TYPE: 20, NAME: 24 } as const
/** So much changes in one step of the kernel. */
const stepBytes = (at: Layout): number => Math.min(WRITE_PAGES, at.pages >> 4) * PAGE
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
  /** What `Head.MOVED` has to be, for `PathHow.KEEPS_NAME`. */
  readonly moved?: number
  readonly wants?: FactsText | undefined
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
/** An open file as a process of the page has it. */
export interface Descriptor {
  readonly slot: number
  readonly fd: number
}
const whileAs = (seen: Stat | undefined): Beside =>
  seen ? { acts: ActsAs.Itself, expected: seen, unchanged: seen } : AS_ITSELF

export class FilesInRust {
  /** For whom the last change was made: root or the programs' user. */
  uid = 0
  /** The files that are open through this, by their handles. */
  private readonly opened = new Map<number, Descriptor>()

  constructor(
    protected readonly core: PageCore,
    private readonly slot: number = PAGE_ITSELF,
  ) {}

  /**
   * What is at a path from the root or from a directory that somebody has open. `undefined` while the page has no core, with nothing
   * changed.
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
    { from = ROOT_INO, isFollowed, how, moved = 0, wants }: Look = {},
  ): Facts | number | undefined {
    const rooted = { how: how ?? (isFollowed ? PathHow.FOLLOWED : 0), moved }
    return this.core.look(this.slot, path, { acts: ActsAs.Itself, from, rooted }, wants)
  }
  /** The path from the filesystem root to the directory identified by its row. */
  placeOf(path: string, how: Omit<Look, "wants">): string | number {
    const facts = this.look(path, { ...how, wants: FactsText.PATH })
    return typeof facts === "object" ? facts.text : this.core.sure(facts)
  }
  /** 0 when something has this name, also a link that leads nowhere. Otherwise as `sure`. */
  isThere(path: string): number {
    const facts = this.look(path)
    if (typeof facts !== "object") return this.core.sure(facts)
    return facts.stat ? 0 : -Errno.NOENT
  }
  /** Keep a replacement or a file somebody has written to. A change of mode alone need not make the page look again. */
  unlinkSeen(path: string, stat: Stat): number {
    return orAgain(this.core.sure(this.unlink(path, whileAs(stat))))
  }
  /** All that a file of `/proc` says, or a negative errno. `handle` is what the page has open there, with a look at its rights. */
  textOf(handle: number): Uint8Array<ArrayBuffer> | number | undefined {
    return this.core.ask((core) => core.textOf(handle))
  }

  /**
   * Opens a file and answers its handle, or a negative errno. It goes back with `close`. `hasMade` says whether the file is new. The
   * page can have as many files open as any process. `slot` is another process that has the file then.
   */
  open(
    path: string,
    flags: number,
    mode: number,
    beside: Beside,
    slot = this.slot,
  ): number | undefined {
    const { core } = this
    const bytes = core.putPath(path)
    const follow = flags & OpenFlag.NOFOLLOW ? 0 : FOLLOW
    const access =
      (flags & OpenFlag.READ ? Access.READ : 0) | (flags & OpenFlag.WRITE ? Access.WRITE : 0)
    const how = [
      flags & FOR_PROGRAMS,
      BigInt(rightsOfAccess(access)),
      0n,
      flags & OpenFlag.APPEND ? FdFlag.APPEND : 0,
      mode,
      core.answer,
    ] as const
    const errno = this.change(
      beside,
      ({ runtime_fs }) => runtime_fs.path_open_mode(FROM_ROOT, follow, core.path, bytes, ...how),
      slot,
    )
    if (errno !== 0) return errno
    return this.handleOf({ slot, fd: core.view.getUint32(core.answer, true) })
  }
  private handleOf(own: Descriptor): number {
    const handle = this.core.handleOf(own.slot, own.fd)
    this.opened.set(handle, own)
    return handle
  }
  /**
   * Gives the page a sealed read-only descriptor at offset zero. The caller owns the
   * bytes until this finishes and supplies the same retry loop as PageFiles.patient.
   * Each step can be repeated without opening another descriptor or moving the offset.
   */
  async createMemfd(
    bytes: Uint8Array,
    name: Uint8Array,
    step: (work: () => number) => Promise<number>,
  ): Promise<number> {
    const { core, slot } = this
    if (name.length > MEMFD_NAME_MAX) return -Errno.INVAL
    const fd = await step(() => {
      core.bytes.set(name, core.path)
      return (
        this.counted(AS_ITSELF, ({ runtime_fs }) =>
          runtime_fs.memfd_create(core.path, name.length, Memfd.ALLOW_SEALING, core.answer),
        ) ?? -Errno.NOSYS
      )
    })
    if (fd < 0) return fd
    let finished = false
    try {
      let offset = 0
      while (offset < bytes.length) {
        const count = await step(
          () => this.populate({ slot, fd }, bytes.subarray(offset), offset) ?? -Errno.NOSYS,
        )
        if (count <= 0) return count || -Errno.IO
        offset += count
      }
      const result = await step(
        () => core.make(slot, (_, host, process) => host.finishMemfd(process, fd)) ?? -Errno.NOSYS,
      )
      if (result < 0) return result
      finished = true
      return fd
    } finally {
      if (!finished)
        await step(
          () =>
            core.make(slot, (calls) => calls.wasi_snapshot_preview1.fd_close(fd)) ?? -Errno.NOSYS,
        )
    }
  }

  /** `undefined` for a file that is not open through this. */
  descriptorOf(handle: number): Descriptor | undefined {
    return this.opened.get(handle)
  }
  /**
   * Keeps a pending file in memory while its contents are on the way. A handle for `close`, or 0 when the row has something else by
   * now or the file has its contents.
   */
  hold(row: number, source: Int32Array): number | undefined {
    const kept = this.core.keep(this.slot, row, source)
    return kept === undefined || kept <= 0 ? kept : this.handleOf({ slot: this.slot, fd: kept - 1 })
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
  /** See `PageCore.awaited`. */
  get awaited(): Awaited | undefined {
    return this.core.awaited
  }
  /** See `PageCore.partPause`. */
  get partPause(): PartPause | undefined {
    return this.core.partPause
  }
  over(): void {
    this.core.over()
  }
  /** See `PageCore.waitsForOthers`, and `putAside` for a step that lets others come first. */
  get waitsForOthers(): boolean {
    return this.core.waitsForOthers
  }
  putAside(): () => void {
    return this.core.putAside()
  }
  mustBeWhole(): void {
    this.core.kernel.broken.mustBeWhole()
  }
  /** `undefined` for a file that is not open through this. */
  close(handle: number): number | undefined {
    const { core, opened } = this
    const own = opened.get(handle)
    if (!own) return undefined
    const errno = core.sure(
      core.make(own.slot, ({ wasi_snapshot_preview1: wasi }) => wasi.fd_close(own.fd)),
    )
    if (errno === BLOCK) return BLOCK
    opened.delete(handle)
    return errno === 0 ? 0 : -Math.abs(errno)
  }

  /** What an open file is. `undefined` for one that is not open through this. */
  statOpen(handle: number): Stat | number | undefined {
    const { core } = this
    const own = this.opened.get(handle)
    if (!own) return undefined
    const { slot, fd } = own
    const facts = core.lookAtOpen(slot, fd)
    if (typeof facts === "object") return facts.stat ?? -Errno.NOENT
    // Only a program's call tells of a file in `/proc`.
    if (facts !== -StoreErrno.XDEV) return core.sure(facts)
    const stat = newStat()
    const errno = this.ended(
      AS_ITSELF,
      ({ runtime_fs }) => runtime_fs.fd_filestat_ext(fd, core.answer, STAT_BYTES),
      slot,
    )
    if (errno !== 0) return core.sure(errno)
    this.tell(stat)
    return stat
  }
  /** Where an open directory is now, also one of `/proc`. */
  pathOf(handle: number): string | number {
    const { core } = this
    const own = this.opened.get(handle)
    if (!own) return -Errno.BADF
    const facts = core.lookAtOpen(own.slot, own.fd, FactsText.PATH)
    return typeof facts === "object" ? facts.text : core.sure(facts)
  }
  /** 0, or `BUSY` when this open directory is the top of a mounted volume or has one below it. */
  mayEmpty(handle: number): number {
    const { core } = this
    const own = this.opened.get(handle)
    if (!own) return -Errno.BADF
    const facts = core.lookAtOpen(own.slot, own.fd, FactsText.VOLUMES)
    if (typeof facts !== "object") return core.sure(facts)
    return facts.hasVolumes ? -StoreErrno.BUSY : 0
  }
  /** What an open file is called now, or the last name that it had. */
  nameOf(handle: number): string | number {
    const own = this.opened.get(handle)
    if (!own) return -Errno.BADF
    const name = this.textOfLink(`/proc/self/fd/${own.fd}`, AS_ITSELF, own.slot)
    return typeof name === "string" ? name : this.core.sure(name)
  }

  /** The bytes at a place. It may bring less than there is, but not nothing. */
  read(handle: number, into: Uint8Array, place: number): number | undefined {
    const own = this.opened.get(handle)
    return own && this.core.read(own.slot, own.fd, into, place)
  }
  /**
   * The same from the position on, which moves with it. Only the page has this open file, so nobody else moves it meanwhile. Rust's own
   * call would move it at once over all that is wanted, also what later steps have to bring.
   */
  readNext(handle: number, into: Uint8Array): number | undefined {
    const from = this.seek(handle, 0, Whence.CUR)
    if (from === undefined || from < 0) return from
    const count = this.read(handle, into, from)
    if (count === undefined || count <= 0) return count
    const errno = this.seek(handle, from + count, Whence.SET)
    return errno === undefined || errno < 0 ? errno : count
  }
  /**
   * What it answers for has become part of the file in one change. That is all, up to 4 MiB, unless few pages are left or a program has
   * mapped a part of the file. With `seen` only while the file is still as it was then. Without a place it goes to where
   * the open file is, and that moves with it.
   */
  write(
    handle: number,
    from: Uint8Array,
    place: number = AT_POSITION,
    seen?: Stat,
  ): number | undefined {
    const own = this.opened.get(handle)
    if (!own) return undefined
    return this.populate(own, from, place, seen)
  }
  private populate(
    { slot, fd }: Descriptor,
    from: Uint8Array,
    place: number,
    seen?: Stat,
  ): number | undefined {
    const { core } = this
    const beside = whileAs(seen)
    if (from.length > AREA.STAGE_BYTES) {
      const count = core.writeLong(slot, fd, from, place, beside)
      if (count !== undefined) return count
    }
    return core.write(slot, fd, from.subarray(0, AREA.STAGE_BYTES), place, beside)
  }
  /**
   * Takes what the holes in `bytes` of an open file from `from` on need, and leaves its contents as they are. Answers for how many
   * bytes. These are all, or without room none. With `seen` only while the file is still as it was then. That is one step of the
   * kernel, because each step changes the time of the file, so it can be for fewer.
   */
  reserve(handle: number, from: number, bytes: number, seen?: Stat): number | undefined {
    const own = this.opened.get(handle)
    if (!own) return undefined
    const count = seen ? Math.min(bytes, stepBytes(this.core.kernel.at)) : bytes
    const errno = this.ended(
      whileAs(seen),
      ({ wasi_snapshot_preview1: wasi }) => wasi.fd_allocate(own.fd, BigInt(from), BigInt(count)),
      own.slot,
    )
    return errno === 0 ? count : errno
  }
  /** Moves the position, and answers where it is now. */
  seek(handle: number, offset: number, whence: number): number | undefined {
    const { core } = this
    const own = this.opened.get(handle)
    if (!own) return undefined
    const errno = this.ended(
      AS_ITSELF,
      ({ wasi_snapshot_preview1: wasi }) =>
        wasi.fd_seek(own.fd, BigInt(offset), whence, core.answer),
      own.slot,
    )
    return errno === 0 ? Number(core.view.getBigInt64(core.answer, true)) : errno
  }
  /** With `seen` only while the file is still as it was then. */
  truncate(handle: number, bytes: number, seen?: Stat): number | undefined {
    const own = this.opened.get(handle)
    if (!own) return undefined
    return this.core.truncate(own.slot, own.fd, bytes, whileAs(seen))
  }
  /**
   * 0 when this open file, whose contents are elsewhere, can get so many bytes instead. Otherwise it is refused as the write would be,
   * which would come after those are given up.
   */
  hasRoom(handle: number, bytes: number): number | undefined {
    const own = this.opened.get(handle)
    return own && this.core.hasRoom(own.slot, own.fd, bytes)
  }
  /** Tells `each` of the entries after `after`, which is a cookie or 0, until it is full. */
  readdir(handle: number, after: number, each: DirSink): number | undefined {
    const { core } = this
    const own = this.opened.get(handle)
    if (!own) return undefined
    for (let cookie: bigint | undefined = BigInt(after); ;) {
      const from: bigint = cookie
      const count = this.counted(
        AS_ITSELF,
        ({ wasi_snapshot_preview1: wasi }) =>
          wasi.fd_readdir(own.fd, core.data, AREA.STAGE_BYTES, from, core.answer),
        own.slot,
      )
      if (count === undefined || count < 0) return count
      cookie = this.listed(count, each)
      if (cookie === undefined || count < AREA.STAGE_BYTES) return 0
    }
  }
  /** Tells of the whole entries, and answers where the next one is found. Nothing when there is none, or nobody wants more. */
  private listed(bytes: number, each: DirSink): bigint | undefined {
    const { view, data } = this.core
    let next: bigint | undefined
    for (let at = 0; at + Entry.NAME <= bytes;) {
      const from = data + at
      const length = view.getUint32(from + Entry.LENGTH, true)
      at += Entry.NAME + length
      if (at > bytes) break
      next = view.getBigUint64(from, true)
      const name = this.textAt(from + Entry.NAME, length)
      const ino = Number(view.getBigUint64(from + Entry.INO, true))
      const type = view.getUint8(from + Entry.TYPE)
      // Nothing else has no number there.
      const shown = type === FileType.UNKNOWN ? FileType.FIFO : type
      if (!each(name, ino, shown, Number(next))) return undefined
    }
    return next
  }
  /** What a link says, with a path as `stat`. */
  readlink(path: string, from?: number): string | number | undefined {
    return this.textOfLink(path, { acts: ActsAs.Itself, from })
  }
  private textOfLink(path: string, beside: Beside, slot?: number): string | number | undefined {
    const { core } = this
    const bytes = core.putPath(path)
    const count = this.counted(
      beside,
      ({ wasi_snapshot_preview1: wasi }) =>
        wasi.path_readlink(FROM_ROOT, core.path, bytes, core.data, AREA.STAGE_BYTES, core.answer),
      slot,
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
  /** A time that is `undefined` stays. */
  utimes(
    path: string,
    accessed: bigint | undefined,
    modified: bigint | undefined,
    beside: Beside,
  ): number | undefined {
    const { core } = this
    const bytes = core.putPath(path)
    const which =
      (accessed === undefined ? 0 : SetTime.ATIME) | (modified === undefined ? 0 : SetTime.MTIME)
    const times = [accessed ?? 0n, modified ?? 0n, which] as const
    return this.change(beside, ({ wasi_snapshot_preview1: wasi }) =>
      wasi.path_filestat_set_times(FROM_ROOT, FOLLOW, core.path, bytes, ...times),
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
  private change(
    beside: Beside,
    call: (calls: PageCalls) => number,
    slot = this.slot,
  ): number | undefined {
    const { core } = this
    const first = core.make(slot, call, beside)
    const isRefused = first === PageErrno.NOTCAPABLE
    if (isRefused && beside.acts === ActsAs.Itself) return -Errno.AGAIN
    const errno = isRefused ? core.make(slot, call, { ...beside, acts: ActsAs.User }) : first
    this.uid = isRefused || beside.acts === ActsAs.User ? USER : 0
    return errno === undefined || errno === BLOCK ? errno : -errno
  }
  /** 0 or a negative errno. */
  private ended(
    beside: Beside,
    call: (calls: PageCalls) => number,
    slot = this.slot,
  ): number | undefined {
    const errno = this.core.make(slot, call, beside)
    return errno === undefined || errno === BLOCK ? errno : -errno
  }
  /** How many bytes the call has moved, or a negative errno. */
  private counted(
    beside: Beside,
    call: (calls: PageCalls) => number,
    slot?: number,
  ): number | undefined {
    const { core } = this
    const ended = this.ended(beside, call, slot)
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
