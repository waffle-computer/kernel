/** A page and its local listeners use one set of numbers for retained readable files. */
import { Errno, VfsErrnoError } from "../../../../vfs/errno.ts"
import type { Ending } from "../../own/ending.ts"
import type { ReadRectsRequest } from "../../types/files.ts"
import type { PixelsApi } from "../windows.ts"
import { copyImage, type PixelFile } from "./copy.ts"
import { type Layout, layoutOf } from "./layout.ts"
import { drawingPort } from "./port.ts"

interface Held {
  readonly file: PixelFile
  readonly reads: Set<Promise<ArrayBuffer>>
}

type Open = (path: string, signal: AbortSignal) => Promise<PixelFile>

async function tracked<T>(work: Promise<T>, pending: Set<Promise<T>>): Promise<T> {
  pending.add(work)
  try {
    return await work
  } finally {
    pending.delete(work)
  }
}

export class PixelReads implements PixelsApi {
  private readonly held = new Map<number, Held>()
  private readonly opening = new Set<Promise<number>>()
  private readonly closing = new Set<Promise<void>>()
  private last = 0

  constructor(
    private readonly ending: Ending,
    private readonly open: Open,
  ) {
    ending.onClose(() => this.end())
  }

  openReadFileHandle(path: string): Promise<number> {
    return this.retain((signal) => this.open(path, signal))
  }

  /** A listener takes its own reference before a concurrent release can drop the transfer. */
  retain(acquire: (signal: AbortSignal) => Promise<PixelFile>): Promise<number> {
    return tracked(this.hold(acquire), this.opening)
  }

  private async hold(acquire: (signal: AbortSignal) => Promise<PixelFile>): Promise<number> {
    this.ending.mustGoOn()
    const file = await acquire(this.ending.signal)
    if (this.ending.hasBegun) {
      await file.close()
      throw new VfsErrnoError(Errno.ECANCELED, "Page closed while opening the file")
    }
    const handle = ++this.last
    this.held.set(handle, { file, reads: new Set() })
    return handle
  }

  async closeReadFileHandle(handle: number): Promise<void> {
    const held = this.held.get(handle)
    if (!held) return
    this.held.delete(handle)
    await tracked(this.release(held), this.closing)
  }

  private async release({ reads, file }: Held): Promise<void> {
    await Promise.allSettled(reads)
    await file.close()
  }

  readRects(request: ReadRectsRequest): Promise<ArrayBuffer> {
    return this.read(request, this.ending.signal)
  }

  private async read(request: unknown, signal: AbortSignal): Promise<ArrayBuffer> {
    this.ending.mustGoOn()
    return this.readLayout(layoutOf(request), signal)
  }

  /** For a request that `layoutOf` has checked already, as the page does before it loads this reader. */
  async readLayout(layout: Layout, signal = this.ending.signal): Promise<ArrayBuffer> {
    const held = this.held.get(layout.handle)
    if (!held) throw new VfsErrnoError(Errno.EBADF, "Unknown read file handle")
    return tracked(copyImage(held.file, layout, signal), held.reads)
  }

  async createReadRectsPort(): Promise<MessagePort> {
    this.ending.mustGoOn()
    return drawingPort(this.ending.signal, (request, signal) => this.read(request, signal))
  }

  private async end(): Promise<void> {
    const closing = Array.from(this.closing)
    for (const handle of this.held.keys()) closing.push(this.closeReadFileHandle(handle))
    const [results] = await Promise.all([
      Promise.allSettled(closing),
      Promise.allSettled(this.opening),
    ])
    const failed = results.find((result) => result.status === "rejected")
    if (failed) throw failed.reason
  }
}
