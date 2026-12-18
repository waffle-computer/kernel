import { attachPipePublicationRegistry, type PipeSharedHandle } from "../../../proc/pipes.js"
import { returnPipeBuffer, wantsReturn } from "../../../proc/pipe/reuse.js"
import type { PipeReturnSink } from "../../../proc/worker-pipes.js"

/** A closed pipe the page has dropped, and what may still touch its buffer. */
interface PendingReturn {
  readonly root: number
  readonly pipe: PipeSharedHandle
  /** Images of processes that had ended, whose Workers are not proven stopped. */
  readonly images: Set<object>
  ownerHolds: boolean
  kernelHolds: boolean
}

interface RootImages {
  /** The pid each launched image runs, until its Worker's stop is proven. */
  readonly images: Map<object, number>
  readonly pending: Set<PendingReturn>
}

/**
 * Decides when the buffer of a closed pipe may serve its maker's next one. The page dropped the
 * pipe; then the process owner and the fs kernel must drop it too, and so must every Worker that can
 * still run a transfer on it. A live process holds the kernel's pin on its descriptor for a
 * transfer, and the pipe cannot close under a pin. A process that ended has no pins, so its
 * Workers count until their stop is proven. A stop that proves nothing keeps every buffer such a
 * Worker could hold from being used again.
 */
export class PipeReturns implements PipeReturnSink {
  readonly #roots = new Map<number, RootImages>()
  readonly #pending = new Map<string, PendingReturn>()
  /** The pipes the fs kernel maps. */
  readonly #kernel = new Set<string>()

  /** An image of process `pid` launches under root `root`: its Worker may map the root's pipes. */
  imageMapped(root: number, image: object, pid: number): void {
    const record = this.#roots.get(root) ?? { images: new Map(), pending: new Set() }
    this.#roots.set(root, record)
    record.images.set(image, pid)
    for (const entry of record.pending) if (ended(entry.pipe, pid)) entry.images.add(image)
  }

  /** Every Worker of the image is proven stopped. */
  imageStopped(root: number, image: object): void {
    const record = this.#roots.get(root)
    if (!record?.images.delete(image)) return
    for (const entry of record.pending) if (entry.images.delete(image)) this.#settle(entry)
    if (!record.images.size) this.rootRetired(root)
  }

  /** No program of the root is left to use a buffer again. */
  rootRetired(root: number): void {
    const record = this.#roots.get(root)
    if (!record) return
    this.#roots.delete(root)
    for (const entry of record.pending) this.#pending.delete(entry.pipe.id)
  }

  retired(root: number, pipe: PipeSharedHandle): void {
    const record = this.#roots.get(root)
    if (!record || !wantsReturn(pipe)) return
    const images = new Set<object>()
    for (const [image, pid] of record.images) if (ended(pipe, pid)) images.add(image)
    const entry = { root, pipe, images, ownerHolds: true, kernelHolds: this.#kernel.has(pipe.id) }
    record.pending.add(entry)
    this.#pending.set(pipe.id, entry)
  }

  pending(id: string): boolean {
    return this.#pending.has(id)
  }

  /** The process owner dropped the pipe. */
  ownerRetired(id: string): void {
    const entry = this.#pending.get(id)
    if (!entry) return
    entry.ownerHolds = false
    this.#settle(entry)
  }

  kernelMapped(id: string): void {
    this.#kernel.add(id)
  }

  kernelUnmapped(id: string): void {
    this.#kernel.delete(id)
    const entry = this.#pending.get(id)
    if (!entry) return
    entry.kernelHolds = false
    this.#settle(entry)
  }

  #settle(entry: PendingReturn): void {
    if (entry.ownerHolds || entry.kernelHolds || entry.images.size) return
    this.#pending.delete(entry.pipe.id)
    this.#roots.get(entry.root)?.pending.delete(entry)
    returnPipeBuffer(entry.pipe, entry.pipe.wake)
  }
}

/** Whether process `pid` of the pipe's root has ended. Its registry row goes when it is reaped. */
function ended(pipe: PipeSharedHandle, pid: number): boolean {
  return !pipe.registry || attachPipePublicationRegistry(pipe.registry).isRevoked(pid)
}
