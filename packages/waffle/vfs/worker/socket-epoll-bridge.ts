import { allocateSharedControl } from "../../memory/allocator.js"
import {
  bytes,
  SharedMemoryAdmissionError,
  type BufferCharge,
  type RuntimeReservations,
} from "../../memory/reservations.js"
import { Errno, VfsErrnoError } from "../errno.js"
import {
  SOCKET_EPOLL_SLAB_BYTES,
  SOCKET_EPOLL_SLAB_SLOTS,
  type SocketEpollWakeEntry,
  type SocketEpollWatchResult,
} from "../kernel/socket-epoll-slab.js"

export {
  SocketEpollBump,
  writeSocketEpollSlot,
  type SocketEpollWakeEntry,
  type SocketEpollWatchResult,
} from "../kernel/socket-epoll-slab.js"

export interface SocketEpollRouterTarget {
  watchSocketEpoll(
    endpointId: number,
    slotIndex: number,
    words: Int32Array,
    onWake: (slotIndex: number, mask: number) => void,
  ): void
  unwatchSocketEpoll(endpointId: number, slotIndex: number): void
}

export interface SocketEpollPageBridgeOptions {
  readonly reservations?: RuntimeReservations | undefined
  readonly exposeOnDelivery?: boolean
  readonly deliverWakes: (entries: readonly SocketEpollWakeEntry[]) => Promise<void>
}

/**
 * Page-owned coordinator for the lazy 96 KiB `SocketEpollSlab` (`waffle-net` <-> `waffle-fs` only)
 * and recheck-on-clear coalesced wakes.
 */
export class SocketEpollPageBridge {
  private router: SocketEpollRouterTarget | undefined
  private slab: SharedArrayBuffer | undefined
  private words: Int32Array | undefined
  private charge: BufferCharge | undefined
  private slabInitPromise: Promise<SharedArrayBuffer> | undefined
  private deliveredToKernel = false
  private kernelStopped = false
  private kernelUnproven = false
  private disposed = false
  private wakeInFlight = false
  private readonly pendingWakes = new Map<number, number>()
  private readonly onWakeBound = (slotIndex: number, mask: number) => {
    this.enqueueWake(slotIndex, mask)
  }

  constructor(private readonly options: SocketEpollPageBridgeOptions) {}

  /** Attach or detach the live `KernelSocketRouter` target on the page. */
  setRouter(router: SocketEpollRouterTarget | undefined): void {
    this.router = router
  }

  /** Whether the lazy 96 KiB slab has been allocated. */
  get allocated(): boolean {
    return this.slab !== undefined
  }

  /** Trusted reverse watch registration requested by `waffle-fs`. */
  async watchSocketEpoll(
    endpointId: number,
    slotIndex: number,
    needsSlab: boolean,
  ): Promise<SocketEpollWatchResult> {
    if (this.disposed || this.kernelStopped) {
      throw new VfsErrnoError(Errno.EIO, "Socket epoll bridge is closed")
    }
    if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= SOCKET_EPOLL_SLAB_SLOTS) {
      throw new VfsErrnoError(Errno.ENOSPC, `Invalid socket epoll slab slot ${slotIndex}`)
    }
    const router = this.router
    if (!router) {
      throw new VfsErrnoError(Errno.ENOTSUP, "Socket router is unavailable for epoll watch")
    }
    const slab = await this.ensureSlab()
    if (this.disposed || this.kernelStopped || this.router !== router) {
      this.releaseUndeliveredIfUnused()
      throw new VfsErrnoError(Errno.EIO, "Socket epoll bridge closed during watch")
    }
    router.watchSocketEpoll(endpointId, slotIndex, this.words!, this.onWakeBound)
    if (needsSlab && !this.deliveredToKernel) {
      this.deliveredToKernel = true
      if (this.options.exposeOnDelivery) this.charge?.expose()
    }
    return needsSlab ? { slab } : {}
  }

  /** Trusted reverse unwatch registration requested by `waffle-fs`. */
  unwatchSocketEpoll(endpointId: number, slotIndex: number): void {
    if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= SOCKET_EPOLL_SLAB_SLOTS) {
      return
    }
    this.pendingWakes.delete(slotIndex)
    this.router?.unwatchSocketEpoll(endpointId, slotIndex)
  }

  /** Record proven physical stop of `waffle-fs` and settle the slab charge if allocated. */
  onKernelStopped(): void {
    this.kernelStopped = true
    this.pendingWakes.clear()
    this.settleCharge(true)
  }

  /** Record unproven stop of `waffle-fs`: keep the slab charged permanently as debt. */
  onKernelUnproven(): void {
    this.kernelUnproven = true
    this.pendingWakes.clear()
    this.charge?.unproven()
  }

  /** Dispose the bridge on page teardown; releases an undelivered slab immediately. */
  dispose(): void {
    this.disposed = true
    this.router = undefined
    this.pendingWakes.clear()
    if (!this.deliveredToKernel) {
      this.settleCharge(false)
      return
    }
    if (this.kernelStopped) {
      this.settleCharge(true)
    }
  }

  private ensureSlab(): Promise<SharedArrayBuffer> {
    if (this.slab) return Promise.resolve(this.slab)
    if (this.slabInitPromise) return this.slabInitPromise
    const pending = Promise.resolve().then(() => {
      const slab = this.allocateSlabBuffer()
      this.slab = slab
      this.words = new Int32Array(slab)
      return slab
    })
    this.slabInitPromise = pending
    pending.catch(() => {
      if (this.slabInitPromise === pending) this.slabInitPromise = undefined
    })
    return pending
  }

  private allocateSlabBuffer(): SharedArrayBuffer {
    const reservations = this.options.reservations
    if (!reservations) return allocateSharedControl(SOCKET_EPOLL_SLAB_BYTES)
    let sab: SharedArrayBuffer
    try {
      sab = reservations.buffer("control", {
        kind: "fixed-buffer",
        length: bytes(SOCKET_EPOLL_SLAB_BYTES),
      })
    } catch (error) {
      if (error instanceof SharedMemoryAdmissionError) {
        throw new VfsErrnoError(Errno.ENOMEM, error.message)
      }
      throw new VfsErrnoError(Errno.ENOMEM, "Failed to allocate socket epoll slab")
    }
    const charge = reservations.charge("control", sab)
    if (charge) {
      charge.defer()
      this.charge = charge
    }
    return sab
  }

  private releaseUndeliveredIfUnused(): void {
    if (this.deliveredToKernel || !this.slab) return
    this.settleCharge(false)
  }

  private settleCharge(afterKernelStop: boolean): void {
    const charge = this.charge
    const slab = this.slab
    this.slab = undefined
    this.words = undefined
    this.slabInitPromise = undefined
    if (!charge) return
    this.charge = undefined
    if (this.kernelUnproven) {
      charge.unproven()
      return
    }
    charge.undefer()
    if (afterKernelStop && this.options.exposeOnDelivery && this.deliveredToKernel) {
      charge.expose()
      return
    }
    charge.release()
    if (slab) this.options.reservations?.release("control", slab)
  }

  private enqueueWake(slotIndex: number, mask: number): void {
    if (this.disposed || this.kernelStopped) return
    const prev = this.pendingWakes.get(slotIndex) ?? 0
    this.pendingWakes.set(slotIndex, (prev | mask) >>> 0)
    if (this.wakeInFlight) return
    this.flushWakes()
  }

  private flushWakes(): void {
    if (this.disposed || this.kernelStopped || this.pendingWakes.size === 0) {
      this.wakeInFlight = false
      return
    }
    this.wakeInFlight = true
    const batch: SocketEpollWakeEntry[] = []
    for (const [slotIndex, mask] of this.pendingWakes) {
      batch.push({ slotIndex, mask })
    }
    this.pendingWakes.clear()
    void this.options
      .deliverWakes(batch)
      .catch(() => {})
      .finally(() => {
        this.wakeInFlight = false
        if (!this.disposed && !this.kernelStopped && this.pendingWakes.size > 0) {
          this.flushWakes()
        }
      })
  }
}
