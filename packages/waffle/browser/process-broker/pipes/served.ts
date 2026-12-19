import type { PipeReservation, PipeSharedHandle } from "../../../proc/pipes.js"
import type { WorkerPipeBroker } from "../../../proc/worker-pipes.js"
import { Errno, VfsErrnoError } from "../../../vfs/errno.js"
import { NoticeWaits, type NoticeWaitsHost } from "../notice-waits.js"

/**
 * The page's pipes, served to the fs kernel by id. A Worker-created pipe reaches the page as a
 * notice on its image's attachment port, while the lane that created it hands the kernel the ring
 * of an end it installs on another channel, so the kernel's map can arrive before the pipe does and
 * waits for its notice (`NoticeWaits`). A pipe whose notice can no longer arrive, or that every
 * reference closed, is answered `undefined`.
 */
export class ServedPipes {
  readonly #notices: NoticeWaits

  constructor(
    private readonly pipes: Pick<WorkerPipeBroker, "sharedHandle" | "rootOf" | "release">,
    private readonly host: NoticeWaitsHost,
  ) {
    this.#notices = new NoticeWaits(host)
  }

  /**
   * Pipe `pipeId`'s shared state, once a lane of fs context `installer` installed an end of it.
   * `undefined` when the notice can no longer arrive or every reference closed, so that nobody has
   * the pipe. Rejects with `ENOTSUP` for a pipe attached for another root than the installer's,
   * which still exists.
   */
  async sharedHandle(pipeId: string, installer: number): Promise<PipeSharedHandle | undefined> {
    const rootPid = this.host.rootOf(installer)
    if (!this.pipes.sharedHandle(pipeId)) await this.#notices.until(pipeId, rootPid)
    return this.#served(pipeId, rootPid)
  }

  /**
   * Release the reference `reservation` names on a pipe `sharedHandle` would serve. It looks the
   * pipe up and releases it in one turn: once the pipe retires, its buffer may serve another one.
   * The release does not count as a mapping by the kernel, which never sees the buffer here.
   */
  async release(reservation: PipeReservation, installer: number): Promise<true | undefined> {
    const { pipeId } = reservation
    const rootPid = this.host.rootOf(installer)
    if (!this.pipes.sharedHandle(pipeId)) await this.#notices.until(pipeId, rootPid)
    if (!this.#served(pipeId, rootPid)) return undefined
    this.pipes.release(reservation)
    return true
  }

  /** Pipe `pipeId` as it is now, for an installer of root `rootPid`. */
  #served(pipeId: string, rootPid: number | undefined): PipeSharedHandle | undefined {
    const handle = this.pipes.sharedHandle(pipeId)
    if (handle && this.#foreign(pipeId, rootPid))
      throw new VfsErrnoError(Errno.ENOTSUP, "The pipe belongs to another root")
    return handle
  }

  /**
   * Whether the pipe was attached for another root than `rootPid`. The page checks both map and
   * release requests. Descriptions of a pipe the kernel already maps share that mapping.
   * A rootless attachment belongs to no root. Once the installer is gone, its root is unknown.
   */
  #foreign(pipeId: string, rootPid: number | undefined): boolean {
    const attached = this.pipes.rootOf(pipeId)
    return rootPid !== undefined && attached !== undefined && attached !== rootPid
  }

  /** The root pipe `pipeId` was attached for, if any. */
  rootOf(pipeId: string): number | undefined {
    return this.pipes.rootOf(pipeId)
  }

  /** Pipe `pipeId`'s notice was attached. */
  attached(pipeId: string): void {
    this.#notices.arrived(pipeId)
  }

  /** An image of root `rootPid` had a notice dispatched or its join released. */
  noticed(rootPid: number): void {
    this.#notices.noticed(rootPid)
  }
}
