import { PIPE_FLAGS_KINDS, PIPE_RING_KINDS } from "../../memory/program-buffers.js"
import type { RuntimeReservations } from "../../memory/reservations.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { KernelEndpointServer } from "./host-client.js"
import type { KernelPipeRecipient } from "./protocol.js"

/** A pipe's shared state, as the page serves it to the kernel. */
type KernelPipe = NonNullable<ReturnType<KernelEndpointServer["create"]>>

/** Exposure sink applied before posting mapped pipes or cells to an embedder `workers.fs`. */
export interface KernelEndpointExposure {
  readonly reservations: Pick<RuntimeReservations, "expose" | "ownsBuffer" | "programBuffers">
}

/**
 * The page's record of what one fs kernel maps from `server`: the pipes and description cells it
 * maps now, until it lets each go or stops. Once it stopped it maps and creates nothing, every
 * pipe and cell it still mapped returns to `server`, and a map that was waiting when it stopped
 * gives its pipe or cell straight back.
 */
export class KernelEndpointLedger {
  private readonly pipes = new Map<string, KernelPipe>()
  private readonly cells = new Set<string>()
  private stopped = false

  constructor(
    private readonly server: KernelEndpointServer,
    private readonly exposure?: KernelEndpointExposure,
  ) {}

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
      unmap: (pipeId, recipients) => this.unmapped(pipeId, recipients),
      fault: (error, pid) => server.fault(error, pid),
      cell: (cellId, installer) => this.mappedCell(cellId, installer),
      cellReleased: (cellId) => this.releaseCell(cellId),
      terminalReleased: (endpointId, installer) => server.terminalReleased(endpointId, installer),
    }
  }

  /** The kernel stopped: it maps nothing now. */
  stop(): void {
    this.stopped = true
    for (const pipeId of Array.from(this.pipes.keys())) this.unmapped(pipeId, undefined)
    for (const cellId of Array.from(this.cells)) this.releaseCell(cellId)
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
      this.server.unmap(pipeId, undefined)
      return undefined
    }
    this.pipes.set(pipeId, handle)
    this.exposePipe(handle, true)
    return handle
  }

  /** A new FIFO pipe the kernel holds until it lets it go. */
  private created(opener: number): KernelPipe | undefined {
    if (this.stopped) return undefined
    const handle = this.server.create(opener)
    if (!handle) return undefined
    this.pipes.set(handle.id, handle)
    this.exposePipe(handle, false)
    return handle
  }

  private unmapped(pipeId: string, recipients?: readonly KernelPipeRecipient[]): void {
    if (this.pipes.delete(pipeId)) this.server.unmap(pipeId, recipients)
  }

  private async mappedCell(
    cellId: string,
    installer: number,
  ): Promise<SharedArrayBuffer | undefined> {
    if (this.stopped) return undefined
    const cell = await this.server.cell(cellId, installer)
    if (!cell) return undefined
    if (this.stopped) {
      this.server.cellReleased(cellId)
      return undefined
    }
    this.cells.add(cellId)
    this.exposeCell(cellId, cell)
    return cell
  }

  private releaseCell(cellId: string): void {
    this.cells.delete(cellId)
    this.server.cellReleased(cellId)
  }

  private exposePipe(handle: KernelPipe, mayBeProgramBuffer: boolean): void {
    if (!this.exposure) return
    const { reservations } = this.exposure
    reservations.expose(handle.buffer)
    if (handle.wake.buffer instanceof SharedArrayBuffer) reservations.expose(handle.wake.buffer)
    reservations.expose(handle.registry.buffer)
    if (handle.registry.wake.buffer instanceof SharedArrayBuffer) {
      reservations.expose(handle.registry.wake.buffer)
    }
    if (mayBeProgramBuffer && !reservations.ownsBuffer("control", handle.buffer)) {
      reservations.programBuffers.expose(handle.allocationId ?? handle.id, PIPE_RING_KINDS)
    }
  }

  private exposeCell(cellId: string, cell: SharedArrayBuffer): void {
    if (!this.exposure) return
    const { reservations } = this.exposure
    reservations.expose(cell)
    const allocationId = this.server.cellAllocationId?.(cellId)
    if (allocationId !== undefined && !reservations.ownsBuffer("control", cell)) {
      reservations.programBuffers.expose(allocationId, PIPE_FLAGS_KINDS)
    }
  }
}
