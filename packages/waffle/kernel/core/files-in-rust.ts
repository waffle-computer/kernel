/** The page's calls to the file store in Rust, as root unless they are for another process of the page. */
import { BLOCK } from "../abi/calls.ts"
import { Access, rightsOfAccess } from "../abi/wire.ts"
import { FileSystem } from "../core-ts/combined/devices.ts"
import { FOLLOW, STAT_BYTES, StatHas } from "../core-ts/combined/core/five.ts"
import { Errno, USER } from "../core-ts/combined/kernel/layout.ts"
import { FileType, OpenFlag, type Stat } from "../core-ts/files/src/store.ts"
import { type Beside, FROM_ROOT, PAGE_ITSELF, type PageCalls, type PageCore } from "./page.ts"
import { ActsAs, PageErrno } from "./shared-numbers.ts"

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

export class FilesInRust {
  /** For whom the last change was made: root or the programs' user. */
  uid = 0
  /** The descriptors of the files that are open through this, by their handles. */
  private readonly opened = new Map<number, number>()

  constructor(
    private readonly core: PageCore,
    private readonly slot: number = PAGE_ITSELF,
  ) {}

  /** As `Files.stat` with a path from the root. `undefined` when TypeScript has to make the call, with nothing changed. */
  stat(path: string, follow: boolean, into: FileFacts): number | undefined {
    const { core, slot } = this
    const bytes = core.putPath(path)
    const flags = follow ? FOLLOW : 0
    const errno = core.make(slot, ({ runtime_fs }) =>
      runtime_fs.path_filestat_ext(FROM_ROOT, flags, core.path, bytes, core.answer, STAT_BYTES),
    )
    if (errno === undefined || errno === BLOCK) return errno
    if (errno === 0) this.tell(into)
    return -errno
  }

  /**
   * As `Files.open`, and the handle is one as there. It goes back with `close` here. `hasMade` says whether the file is new. When
   * the page has as many files open as a process can have, TypeScript opens more.
   */
  open(path: string, flags: number, mode: number, beside: Beside): number | undefined {
    const { core, slot } = this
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
    const fd = core.view.getUint32(core.answer, true)
    const handle = core.handleOf(slot, fd)
    this.opened.set(handle, fd)
    return handle
  }
  get hasMade(): boolean {
    return this.core.hasMade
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
  rename(path: string, other: string, beside: Beside): number | undefined {
    const { core } = this
    const bytes = core.putPath(path)
    const otherBytes = core.putPath(other, core.otherPath)
    return this.change(beside, ({ wasi_snapshot_preview1: wasi }) =>
      wasi.path_rename(FROM_ROOT, core.path, bytes, FROM_ROOT, core.otherPath, otherBytes),
    )
  }
  /** Where the page isn't root, it does the same once more as the programs' user. The first try has changed nothing then. */
  private change(beside: Beside, call: (calls: PageCalls) => number): number | undefined {
    const { core, slot } = this
    const first = core.make(slot, call, beside)
    const isRefused = first === PageErrno.NOTCAPABLE
    const errno = isRefused ? core.make(slot, call, { ...beside, acts: ActsAs.User }) : first
    this.uid = isRefused || beside.acts === ActsAs.User ? USER : 0
    return errno === undefined || errno === BLOCK ? errno : -errno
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
