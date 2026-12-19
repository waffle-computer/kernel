import { Errno, VfsErrnoError } from "../errno.js"
import type { KernelEndpointServer } from "./host-client.js"

/** A pipe's shared state, as the page serves it to the kernel. */
type KernelPipe = NonNullable<ReturnType<KernelEndpointServer["create"]>>

/**
 * The page's record of what one fs kernel maps from `server`: the pipes it maps now, until it lets
 * each go or stops. Once it stopped it maps and creates nothing, every pipe it still mapped returns
 * to `server`, and a map that was waiting when it stopped gives its pipe straight back.
 */
export class KernelEndpointLedger {
  private readonly pipes = new Map<string, KernelPipe>()
  private stopped = false

  constructor(private readonly server: KernelEndpointServer) {}

  /** Only the page can associate a filesystem context with a live process root. */
  rootOf(contextKey: number): number | undefined {
    return this.stopped ? undefined : this.server.rootOf?.(contextKey)
  }

  /** What the kernel is served through. */
  serving(): KernelEndpointServer {
    const server = this.server
    return {
      map: (pipeId, installer) => this.mapped(pipeId, installer),
      create: (opener) => this.created(opener),
      release: (reservation, installer) => {
        if (this.stopped)
          return Promise.reject(new VfsErrnoError(Errno.EIO, "The kernel stopped before release"))
        return server.release(reservation, installer)
      },
      unmap: (pipeId) => this.unmapped(pipeId),
      fault: (error, pid) => server.fault(error, pid),
      cell: (cellId, installer) =>
        this.stopped ? Promise.resolve(undefined) : server.cell(cellId, installer),
      cellReleased: (cellId) => server.cellReleased(cellId),
      terminalReleased: (endpointId, installer) => server.terminalReleased(endpointId, installer),
    }
  }

  /** The kernel stopped: it maps nothing now. */
  stop(): void {
    this.stopped = true
    for (const pipeId of Array.from(this.pipes.keys())) this.unmapped(pipeId)
  }

  /** Pipes the kernel maps now. */
  get size(): number {
    return this.pipes.size
  }

  private async mapped(pipeId: string, installer: number): ReturnType<KernelEndpointServer["map"]> {
    if (this.stopped) return undefined
    const handle = await this.server.map(pipeId, installer)
    if (!handle) return undefined
    if (this.stopped) {
      this.server.unmap(pipeId)
      return undefined
    }
    this.pipes.set(pipeId, handle)
    return handle
  }

  /** A new FIFO pipe the kernel holds until it lets it go. */
  private created(opener: number): KernelPipe | undefined {
    if (this.stopped) return undefined
    const handle = this.server.create(opener)
    if (handle) this.pipes.set(handle.id, handle)
    return handle
  }

  private unmapped(pipeId: string): void {
    if (this.pipes.delete(pipeId)) this.server.unmap(pipeId)
  }
}
