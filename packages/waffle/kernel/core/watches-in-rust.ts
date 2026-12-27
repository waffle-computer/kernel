/** The page's calls to watch files in Rust. All watches of a page have one descriptor, in the process of the page. */
import { Errno as Vfs, VfsErrnoError } from "../../vfs/errno.ts"
import { Errno } from "../core-ts/combined/kernel/layout.ts"
import { Flag } from "../core-ts/terminals/event-calls.ts"
import { LockTaken } from "../core-ts/files/src/shared/lock.ts"
import { BYTES_AT_ONCE, PAGE_ITSELF, type PageCall, type PageCore, retryIfHeld } from "./page.ts"

/** Where the list of a `read` is, behind the count that it answers: one piece, with its place and its length. */
const [LIST, WORD_BYTES] = [16, 4]

export class WatchesInRust {
  constructor(
    private readonly core: PageCore,
    private readonly slot: number = PAGE_ITSELF,
    private fd?: number,
  ) {}

  private call(what: string, work: PageCall): number {
    const { core, slot } = this
    retryIfHeld(core, what)
    if (!core.ready) throw new VfsErrnoError(Vfs.ENOMEM, `no instance to ${what}`)
    const result = core.make(slot, work)
    if (result !== undefined) return result
    if (slot === PAGE_ITSELF && !core.hasProcess)
      throw new VfsErrnoError(Vfs.EAGAIN, `no process to ${what}`)
    throw new VfsErrnoError(Vfs.EIO, `Rust could not ${what}`)
  }
  private descriptor(): number {
    if (this.fd === undefined) throw new VfsErrnoError(Vfs.EIO, "missing watch descriptor")
    return this.fd
  }

  /** As `FileWatches.open` for the page. Answers the number of its watcher, or a negative errno. */
  open(): number {
    return this.call("open a watch", ({ runtime_fs }, core, slot) => {
      // Somebody may have taken the lock between the two calls, and then this is made again.
      const fd = this.fd ?? runtime_fs.inotify_init1(Flag.CLOEXEC | Flag.NONBLOCK)
      if (fd < 0) return fd
      this.fd = fd
      return core.watchForPage(slot, fd)
    })
  }
  /** Watches what a path from the root leads to. Answers the number of the watch, or a negative errno. */
  add(path: string, mask: number): number {
    const { core } = this
    const fd = this.descriptor()
    // The page's process has no directory to begin at.
    const bytes = core.putPath(path === "" || path.startsWith("/") ? path : `/${path}`)
    return this.call("add a watch", ({ runtime_fs }) =>
      runtime_fs.inotify_add_watch(fd, core.path, bytes, mask),
    )
  }
  remove(number: number): number {
    const fd = this.descriptor()
    return this.call("remove a watch", ({ runtime_fs }) => runtime_fs.inotify_rm_watch(fd, number))
  }
  /** How many bytes came, or nothing when the page must try again for the lock. */
  take(into: Uint8Array): number | undefined {
    const { core } = this
    const errno = this.read(this.descriptor())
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
      return this.call("read watch events", ({ wasi_snapshot_preview1: wasi }) =>
        wasi.fd_read(fd, list, 1, answer),
      )
    } catch (error) {
      if (error instanceof LockTaken) return undefined
      throw error
    }
  }
}
