/**
 * The files, memfds and pipe ends that one listener has for its service. The service knows them by IDs, which can't be guessed and mean
 * nothing to another listener. It never sees a descriptor.
 *
 * The listener looks at what the service says: lengths, names, and that nobody changes the bytes meanwhile.
 */
import { Errno } from "../../../../../vfs/errno.ts"
import type { ReceivedTransfer, TransferPipe } from "../../../types/network.ts"
import type { SocketPlace } from "../socket-file.ts"
import { Descriptors, type TransferWorld } from "./descriptors.ts"
import { canceled, wrong } from "./errors.ts"
import { Held, type LetGo } from "./held.ts"

export type { TransferWorld } from "./descriptors.ts"

/** A file that somebody has open, however long the service has its ID. */
export interface ReadableFile {
  readonly slot: number
  readonly fd: number
  /** The second time nothing happens. */
  close(): Promise<void>
}
/** Keeps what an ID stands for, also when the service releases the ID meanwhile. */
export interface Pinned {
  /** Open in the process of the page's sockets until `unpin`. */
  readonly descriptor: number
  duplicate(signal: AbortSignal): Promise<ReadableFile>
  /** The second time nothing happens. */
  unpin(): void
}
export interface Adopted {
  readonly handles: ReceivedTransfer["handles"]
  /** A socket was among them, which no service can have. It is closed. */
  readonly isTruncated: boolean
}

interface Operation {
  cancel(): void
  readonly over: Promise<unknown>
}
/** What an ID stands for. */
interface Transfer {
  readonly held: Held
  readonly letGo: LetGo
  /** The one that reads or writes this end of a pipe. */
  operation?: Operation | undefined
}
type Work<T> = (fd: number, isOver: () => boolean) => Promise<T>

const isEnded = (): Error => canceled("The listener is closed")

export class Transfers {
  private readonly descriptors: Descriptors
  private readonly transfers = new Map<string, Transfer>()
  /** What makes or closes something. */
  private readonly running = new Set<Promise<unknown>>()
  private ending: Promise<void> | undefined
  /** Aborted when the end begins, for whatever waits for a file. */
  private readonly stopping = new AbortController()

  constructor(private readonly world: TransferWorld) {
    this.descriptors = new Descriptors(world)
  }
  /** Settled when nothing of the service is open, but for what somebody else still has pinned. */
  end(): Promise<void> {
    return (this.ending ??= this.stop())
  }
  private async stop(): Promise<void> {
    const { running, stopping, transfers } = this
    stopping.abort(isEnded())
    for (const id of Array.from(transfers.keys())) void this.track(this.drop(id))
    while (running.size > 0) await Promise.allSettled(running)
    this.descriptors.stop()
  }
  private track<T>(work: Promise<T>): Promise<T> {
    const { running } = this
    const over = work.then(
      () => void running.delete(over),
      () => void running.delete(over),
    )
    running.add(over)
    return work
  }

  /** `making` answers what is open then. */
  private async made(making: () => Promise<readonly number[]>): Promise<readonly string[]> {
    if (this.ending) throw isEnded()
    return this.track(this.keptOnce(making()))
  }
  private async keptOnce(making: Promise<readonly number[]>): Promise<readonly string[]> {
    const all = await making
    if (!this.ending) return all.map((fd) => this.keep(fd))
    await Promise.all(all.map((fd) => this.descriptors.close(fd)))
    throw isEnded()
  }
  private keep(fd: number): string {
    const held = new Held(fd, () => this.track(this.descriptors.close(fd)))
    const id = crypto.randomUUID()
    this.transfers.set(id, { held, letGo: held.pin() })
    return id
  }
  private of(id: string): Transfer {
    if (this.ending) throw isEnded()
    const transfer = this.transfers.get(id)
    if (!transfer) throw wrong(Errno.EBADF, "The listener has no such handle")
    return transfer
  }

  /**
   * The user of the service has to be allowed to read it. Links are not followed. Contents that come later are brought first, which
   * can take as long as a download, and there is no ID for a file that nobody could read.
   */
  async openFile(place: SocketPlace): Promise<string> {
    const { signal } = this.stopping
    const [id] = await this.made(async () => [await this.descriptors.openFile(place, signal)])
    return id!
  }
  async createMemfd(bytes: Uint8Array, name: Uint8Array): Promise<string> {
    const [id] = await this.made(async () => [await this.descriptors.createMemfd(bytes, name)])
    return id!
  }
  async createPipe(): Promise<TransferPipe> {
    const [read, write] = await this.made(() => this.descriptors.createPipe())
    return { read: read!, write: write! }
  }
  /**
   * Takes over descriptors that have come with a message. When the listener is closed by then, it closes them and throws. So whoever
   * calls this has nothing left to close.
   */
  adopt(files: readonly number[]): Adopted {
    const { descriptors } = this
    if (this.ending) {
      this.closeAll(files)
      throw isEnded()
    }
    const known = files.map((fd) => ({ fd, nature: descriptors.natureOf(fd) }))
    const refused = known.filter(({ nature }) => nature?.isSocket ?? true)
    this.closeAll(refused.map(({ fd }) => fd))
    const handles = known.flatMap(({ fd, nature }) => {
      if (!nature || nature.isSocket) return []
      const { isPipe, isReadable, isRegular } = nature
      return [{ id: this.keep(fd), readable: isReadable && (isPipe || isRegular), pipe: isPipe }]
    })
    return { handles, isTruncated: refused.length > 0 }
  }
  private closeAll(files: readonly number[]): void {
    for (const fd of files) void this.track(this.descriptors.close(fd))
  }

  /** In the call itself, so that a release that comes next can't be faster. */
  pin(id: string): Pinned {
    const { held } = this.of(id)
    const letGo = held.pin()
    let isPinned = true
    return {
      descriptor: held.fd,
      duplicate: async (signal) => {
        if (signal.aborted) throw canceled("The operation was cancelled")
        if (this.ending) throw isEnded()
        if (!isPinned) throw wrong(Errno.EBADF, "The handle is not pinned any more")
        return this.duplicate(held)
      },
      unpin: () => {
        isPinned = false
        letGo().catch(() => {})
      },
    }
  }
  private duplicate(held: Held): ReadableFile {
    const { fd } = held
    this.mustBeReadable(fd)
    return { slot: this.world.slot, fd, close: held.pin() }
  }
  private mustBeReadable(fd: number): void {
    const nature = this.descriptors.natureOf(fd)
    if (!nature?.isRegular) throw wrong(Errno.EINVAL, "Not a regular file")
    if (!nature.isReadable) throw wrong(Errno.EBADF, "Not open for reading")
  }

  async readAt(id: string, offset: bigint, length: number): Promise<Uint8Array<ArrayBuffer>> {
    const { held } = this.of(id)
    this.mustBeReadable(held.fd)
    if (offset < 0n || offset > BigInt(Number.MAX_SAFE_INTEGER - length))
      throw wrong(Errno.EINVAL, "No place in a file")
    const { signal } = this.stopping
    const letGo = held.pin()
    try {
      return await this.track(this.descriptors.readAt(held.fd, Number(offset), length, signal))
    } finally {
      await letGo()
    }
  }
  /** No bytes when nobody can write any more. */
  async readPipe(id: string, most: number, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
    const work: Work<Uint8Array<ArrayBuffer>> = (fd, isOver) =>
      this.descriptors.readPipe(fd, most, isOver)
    return this.operate(this.endOf(id, "isReadable"), work, signal)
  }
  /** Answers how many bytes have gone. */
  async writePipe(id: string, bytes: Uint8Array, signal?: AbortSignal): Promise<number> {
    const work: Work<number> = (fd, isOver) => this.descriptors.writePipe(fd, bytes, isOver)
    return this.operate(this.endOf(id, "isWritable"), work, signal)
  }
  private endOf(id: string, right: "isReadable" | "isWritable"): Transfer {
    const transfer = this.of(id)
    const nature = this.descriptors.natureOf(transfer.held.fd)
    if (!nature?.isPipe) throw wrong(Errno.EINVAL, "Not a pipe")
    if (!nature[right]) throw wrong(Errno.EACCES, "The other end of the pipe is for this")
    if (transfer.operation) throw wrong(Errno.EAGAIN, "Something waits for this pipe already")
    return transfer
  }
  private async operate<T>(
    transfer: Transfer,
    work: Work<T>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    let isOver = signal?.aborted ?? false
    const cancel = (): void => {
      isOver = true
      this.descriptors.goOn()
    }
    const over = this.track(work(transfer.held.fd, () => isOver))
    transfer.operation = { cancel, over }
    signal?.addEventListener("abort", cancel, { once: true })
    try {
      return await over
    } finally {
      transfer.operation = undefined
      signal?.removeEventListener("abort", cancel)
    }
  }

  /** The ID is gone at once, and what waits for its pipe is cancelled. */
  async release(id: string): Promise<void> {
    this.of(id)
    await this.track(this.drop(id))
  }
  private async drop(id: string): Promise<void> {
    const { letGo, operation } = this.transfers.get(id)!
    this.transfers.delete(id)
    operation?.cancel()
    // It may still use the descriptor in this very step.
    await operation?.over.catch(() => {})
    await letGo()
  }
}
