/** The page's calls to the file store in Rust, as root unless they are for another process of the page. */
import { BLOCK } from "../abi/calls.ts"
import { Access, rightsOfAccess } from "../abi/wire.ts"
import { FileSystem } from "../core-ts/combined/devices.ts"
import { FOLLOW, STAT_BYTES, StatHas } from "../core-ts/combined/core/five.ts"
import { Errno, USER } from "../core-ts/combined/kernel/layout.ts"
import { FileType, OpenFlag, type Stat } from "../core-ts/files/src/store.ts"
import type { Filling } from "../core-ts/combined/unfinished.ts"
import { AREA } from "./area.ts"
import type { Contents } from "./host-calls.ts"
import { type Beside, FROM_ROOT, PAGE_ITSELF, type PageCalls, type PageCore } from "./page.ts"
import { Memfd, MEMFD_NAME_MAX } from "./regions.ts"
import { ActsAs, PageErrno } from "./shared-numbers.ts"
import { VolumesInRust } from "./volumes-in-rust.ts"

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
const AS_ITSELF: Beside = { acts: ActsAs.Itself }
const whileAs = (seen: Stat | undefined): Beside =>
  seen ? { acts: ActsAs.Itself, expected: seen, unchanged: seen } : AS_ITSELF

export class FilesInRust {
  /** For `Volumes`. */
  readonly volumes: VolumesInRust
  /** For whom the last change was made: root or the programs' user. */
  uid = 0
  /** The descriptors of the files that are open through this, by their handles. */
  private readonly opened = new Map<number, number>()

  constructor(
    private readonly core: PageCore,
    private readonly slot: number = PAGE_ITSELF,
  ) {
    this.volumes = new VolumesInRust(core)
  }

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
  /** All that a file of `/proc` says, or a negative errno. `handle` is what the page has open there, with a look at its rights. */
  textOf(handle: number): Uint8Array<ArrayBuffer> | number | undefined {
    return this.core.ask((core) => core.textOf(handle))
  }

  /**
   * As `Files.open`, and the handle is one as there. It goes back with `close` here. `hasMade` says whether the file is new. When
   * the page has as many files open as a process can have, TypeScript opens more.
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
    if (errno !== 0) return errno === -Errno.MFILE ? undefined : errno
    return this.handleOf(core.view.getUint32(core.answer, true))
  }
  private handleOf(fd: number): number {
    const handle = this.core.handleOf(this.slot, fd)
    this.opened.set(handle, fd)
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
          () => this.populate(fd, bytes.subarray(offset), offset) ?? -Errno.NOSYS,
        )
        if (count <= 0) return count || -Errno.IO
        offset += count
      }
      const result = await step(
        () =>
          core.make(slot, (_, host, process) => host.finishMemfd(process, fd) ?? -Errno.NOSYS) ??
          -Errno.NOSYS,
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

  /** As `Files.hold`, for `close` here. TypeScript keeps more than a process can have, as with `open`. */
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
    const errno =
      core.make(slot, ({ wasi_snapshot_preview1: wasi }) => wasi.fd_close(fd)) ??
      core.closeInTypeScript(slot, fd)
    if (errno === BLOCK) return BLOCK
    opened.delete(handle)
    return errno === 0 ? 0 : -Math.abs(errno)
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
    const fd = this.opened.get(handle)
    if (fd === undefined) return undefined
    return this.populate(fd, from, place, seen)
  }
  private populate(fd: number, from: Uint8Array, place: number, seen?: Stat): number | undefined {
    const { core, slot } = this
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
