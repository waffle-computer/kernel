/**
 * The files and pipes of one listener, for the page's own calls and for what its service asks over the port. The descriptors
 * belong to `Transfers`, and the numbers that `readRects` takes to the page's reader. Here is only who may use which number, and
 * what happens to a call that is under way when the listener closes.
 */
import { EBADF } from "../../../../../core/control/errno.ts"
import { untilAborted } from "../../../../../core/control/until-aborted.ts"
import type { ReceivedTransfer, TransferPipe } from "../../../types/network.ts"
import { KernelError } from "../../../../tables/kernel-error.ts"
import type { SocketPlace } from "../socket-file.ts"
import { canceled, errnoOf } from "./errors.ts"
import { fileName, lengthOf, memfdBytes, memfdName, offsetOf, pipeBytes } from "./input.ts"

/** An ID that `release` can't take the file from until `unpin`. */
export interface Pinned<Readable> {
  /** Its number in the process of the page's sockets, which stays the same as long. Never for the service. */
  readonly descriptor: number
  duplicate(signal: AbortSignal): Promise<Readable>
  unpin(): void
}
/** Files of a message that have IDs now. */
export interface Adopted {
  readonly handles: ReceivedTransfer["handles"]
  /** Not all of them can have one. The others are closed. */
  readonly isTruncated: boolean
}
/** The descriptors of one listener, by the IDs that its service knows. An aborted signal ends a call that waits. */
export interface Transfers<Readable> {
  openFile(place: SocketPlace): Promise<string>
  createMemfd(bytes: Uint8Array, name: Uint8Array): Promise<string>
  createPipe(): Promise<TransferPipe>
  readPipe(id: string, most: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>>
  writePipe(id: string, bytes: Uint8Array, signal: AbortSignal): Promise<number>
  readAt(id: string, offset: bigint, length: number): Promise<Uint8Array<ArrayBuffer>>
  /** Throws at once for an ID that isn't there. */
  pin(id: string): Pinned<Readable>
  release(id: string): Promise<void>
  /** Takes what a message has brought in the call itself. All are closed when it throws. */
  adopt(numbers: readonly number[]): Adopted
  /** Closes all of them, also what arrives later. */
  end(): Promise<void>
}
/** The page's one reader of pixels. It gives numbers to all listeners, and doesn't know which one has which. */
export interface PixelNumbers<Readable> {
  /** An aborted `stop` ends it, also while it waits for the contents of the file. */
  retain(acquire: () => Promise<Readable>, stop: AbortSignal): Promise<number>
  closeReadFileHandle(file: number): Promise<void>
}
/** Loads it with the first call, which can take as long as a download. */
export type LoadPixels<Readable> = () => Promise<PixelNumbers<Readable>>

type Work<T> = (signal: AbortSignal) => Promise<T>

export class ListenerFiles<Readable = unknown> {
  private readonly stopping = new AbortController()
  private readonly running = new Set<Promise<unknown>>()
  /** The numbers that this listener has got, and who closes them. */
  private readonly kept = new Map<number, PixelNumbers<Readable>>()
  private ending: Promise<void> | undefined

  constructor(
    private readonly transfers: Transfers<Readable>,
    private readonly loadPixels: LoadPixels<Readable>,
    /** Whose rights count for `openFile`. */
    private readonly user: Pick<SocketPlace, "uid" | "gid">,
    /** Aborted when the page begins to end, which is a while before it closes its listeners. */
    private readonly pageEnding: AbortSignal,
  ) {}

  openFile(directory: number, name: string): Promise<string> {
    // One by one. Whoever made this may have given more than a user, such as the place of the socket.
    const { uid, gid } = this.user
    return this.made(() => this.transfers.openFile({ directory, name: fileName(name), uid, gid }))
  }
  createMemfd(bytes: Uint8Array, options?: { readonly name?: string }): Promise<string> {
    return this.made(() => this.transfers.createMemfd(memfdBytes(bytes), memfdName(options?.name)))
  }
  createPipe(): Promise<TransferPipe> {
    return this.made(() => this.transfers.createPipe())
  }
  readPipe(id: string, most: number, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
    return this.call((stop) => this.transfers.readPipe(id, lengthOf(most), stop), signal)
  }
  writePipe(id: string, data: Uint8Array, signal?: AbortSignal): Promise<number> {
    return this.call((stop) => this.transfers.writePipe(id, pipeBytes(data), stop), signal)
  }
  readAt(id: string, offset: bigint, length: number): Promise<Uint8Array<ArrayBuffer>> {
    return this.call(() => this.transfers.readAt(id, offsetOf(offset), lengthOf(length)))
  }
  release(id: string): Promise<void> {
    return this.call(() => this.transfers.release(id))
  }

  /** All or none. Whoever has them gives each one back. */
  pinAll(ids: readonly string[]): readonly Pinned<Readable>[] {
    const pins: Pinned<Readable>[] = []
    try {
      for (const id of ids) pins.push(this.transfers.pin(id))
      return pins
    } catch (error) {
      for (const pin of pins) pin.unpin()
      throw error
    }
  }
  /** Not refused at the end either: the owner of the descriptors closes those that come too late. */
  adopt(numbers: readonly number[]): Adopted {
    return this.transfers.adopt(numbers)
  }

  retainReadFileHandle(id: string): Promise<number> {
    return this.call(async (stop) => {
      // Before the load: the service may release the ID in the next moment.
      const held = this.transfers.pin(id)
      try {
        const pixels = await untilAborted(this.loadPixels(), stop)
        return await this.keep(pixels, held, stop)
      } finally {
        held.unpin()
      }
    })
  }
  private async keep(
    pixels: PixelNumbers<Readable>,
    held: Pinned<Readable>,
    stop: AbortSignal,
  ): Promise<number> {
    const file = await pixels.retain(() => held.duplicate(stop), stop)
    if (stop.aborted) {
      await pixels.closeReadFileHandle(file)
      throw canceled()
    }
    this.kept.set(file, pixels)
    return file
  }
  /** Only for a number of this listener. Reads that have begun still get their pixels. */
  closeReadFileHandle(file: number): Promise<void> {
    return this.call(async () => {
      if (!this.kept.has(file)) throw new KernelError(EBADF, "not a file that this listener keeps")
      await this.letGo(file)
    })
  }
  private async letGo(file: number): Promise<void> {
    const pixels = this.kept.get(file)
    this.kept.delete(file)
    await pixels?.closeReadFileHandle(file)
  }

  /** From here on every call is refused. Settled when nothing of this listener is open, also nothing that came late. */
  end(): Promise<void> {
    return (this.ending ??= this.finish())
  }
  private async finish(): Promise<void> {
    this.stopping.abort()
    const transfers = Promise.allSettled([this.transfers.end()])
    await Promise.allSettled(this.running)
    const files = Array.from(this.kept.keys(), (file) => this.letGo(file))
    const all = (await transfers).concat(await Promise.allSettled(files))
    const failed = all.find((one) => one.status === "rejected")
    if (failed) throw failed.reason
  }

  /** For a call that makes an ID. None is worth anything once the listener has closed. */
  private made<T>(work: () => Promise<T>): Promise<T> {
    return this.call(async (stop) => {
      const made = await work()
      if (stop.aborted) throw canceled()
      return made
    })
  }
  private async call<T>(work: Work<T>, given?: AbortSignal): Promise<T> {
    const signals = [this.stopping.signal, this.pageEnding].concat(given ?? [])
    const running = whileNone(signals, work)
    this.running.add(running)
    try {
      return await running
    } catch (error) {
      if (signals.some(isAborted)) throw canceled()
      if (error instanceof KernelError) throw error
      throw new KernelError(errnoOf(error), "the listener's file", error)
    } finally {
      this.running.delete(running)
    }
  }
}

const isAborted = ({ aborted }: AbortSignal): boolean => aborted
/**
 * Does it with a signal that is aborted with the first of these. It has no reason of its own, and nobody listens to them afterwards.
 * An `AbortSignal.any` that somebody listens to keeps a page alive in WebKit.
 */
async function whileNone<T>(signals: readonly AbortSignal[], work: Work<T>): Promise<T> {
  const stop = new AbortController()
  const abort = (): void => stop.abort()
  if (signals.some(isAborted)) throw canceled()
  for (const signal of signals) signal.addEventListener("abort", abort, { once: true })
  try {
    return await work(stop.signal)
  } finally {
    for (const signal of signals) signal.removeEventListener("abort", abort)
  }
}
