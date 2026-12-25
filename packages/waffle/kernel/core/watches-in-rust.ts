/** The page's calls to watch files in Rust. All watches of a page have one descriptor, in the process of the page. */
import { Errno } from "../core-ts/combined/kernel/layout.ts"
import { Flag } from "../core-ts/terminals/event-calls.ts"
import { LockTaken } from "../core-ts/files/src/shared/lock.ts"
import { BYTES_AT_ONCE, PAGE_ITSELF, type PageCore } from "./page.ts"

/** Where the list of a `read` is, behind the count that it answers: one piece, with its place and its length. */
const [LIST, WORD_BYTES] = [16, 4]

/** Each call answers `undefined` when TypeScript has to make it, with nothing changed. */
export class WatchesInRust {
  /** Without a descriptor TypeScript has made the watcher, or will do so, and makes all other calls too. */
  constructor(
    private readonly core: PageCore,
    private readonly slot: number = PAGE_ITSELF,
    private fd?: number,
  ) {}

  /** As `FileWatches.open` for the page. Answers the number of its watcher, or a negative errno. */
  open(): number | undefined {
    return this.core.make(this.slot, ({ runtime_fs }, core, slot) => {
      // Somebody may have taken the lock between the two calls, and then this is made again.
      const fd = this.fd ?? runtime_fs.inotify_init1(Flag.CLOEXEC | Flag.NONBLOCK)
      if (fd < 0) return fd
      this.fd = fd
      return core.watchForPage(slot, fd)
    })
  }
  /** Watches what a path from the root leads to. Answers the number of the watch, or a negative errno. */
  add(path: string, mask: number): number | undefined {
    const { core, slot, fd } = this
    if (fd === undefined) return undefined
    // The page's process has no directory to begin at.
    const bytes = core.putPath(path === "" || path.startsWith("/") ? path : `/${path}`)
    return core.make(slot, ({ runtime_fs }) =>
      runtime_fs.inotify_add_watch(fd, core.path, bytes, mask),
    )
  }
  remove(number: number): number | undefined {
    const { core, slot, fd } = this
    if (fd === undefined) return undefined
    return core.make(slot, ({ runtime_fs }) => runtime_fs.inotify_rm_watch(fd, number))
  }
  /**
   * Puts records that nobody has read into `into`, and answers how many bytes they have. It never throws `LockTaken`: when somebody
   * else has the lock, TypeScript sees that too.
   */
  take(into: Uint8Array): number | undefined {
    const { fd, core } = this
    if (fd === undefined) return undefined
    const errno = this.read(fd)
    if (errno === undefined) return undefined
    if (errno === Errno.AGAIN) return 0
    if (errno !== 0) return -errno
    const { answer, bytes, data, view } = core
    const count = view.getUint32(answer, true)
    into.set(bytes.subarray(data, data + count))
    return count
  }
  private read(fd: number): number | undefined {
    const { answer, data, view } = this.core
    const list = answer + LIST
    view.setUint32(list, data, true)
    view.setUint32(list + WORD_BYTES, BYTES_AT_ONCE, true)
    try {
      return this.core.make(this.slot, ({ wasi_snapshot_preview1: wasi }) =>
        wasi.fd_read(fd, list, 1, answer),
      )
    } catch (error) {
      if (error instanceof LockTaken) return undefined
      throw error
    }
  }
}
