import { attachPipePublicationRegistry, type PipeSharedHandle } from "../../../proc/pipes.js"
import {
  expectPipeBuffer,
  holdPipeBuffer,
  returnPipeBuffer,
  wantsReturn,
} from "../../../proc/pipe/reuse.js"
import { isWorkerPipeDescriptorToken, type PipeReturnSink } from "../../../proc/worker-pipes.js"

const NO_PIPES: ReadonlySet<string> = new Set()

/** How close an image's Workers are to a proven stop. */
const ImageStop = Object.freeze({
  /** Nothing stops them: their process may run for any time. */
  NONE: 0,
  BEGUN: 1,
  /** They were stopped, and no proof of it is expected. */
  UNPROVEN: 2,
} as const)
type ImageStop = (typeof ImageStop)[keyof typeof ImageStop]

/** A closed pipe the page has dropped, and what may still touch its buffer. */
interface PendingReturn {
  readonly root: number
  readonly pipe: PipeSharedHandle
  /** Images that may still move bytes on the pipe, whose Workers are not proven stopped. */
  readonly images: Map<object, LaunchedImage>
  /** The pipe's maker was told not to wait for the buffer. */
  held: boolean
  ownerHolds: boolean
  kernelHolds: boolean
}

interface LaunchedImage {
  readonly pid: number
  /** The pipes the image was started with an end of. */
  readonly inherited: ReadonlySet<string>
  stop: ImageStop
}

interface RootImages {
  /** Every launched image, until its Worker's stop is proven. */
  readonly images: Map<object, LaunchedImage>
  readonly pending: Set<PendingReturn>
}

/**
 * Decides when the buffer of a closed pipe may serve its maker's next one. The page dropped the
 * pipe; then the process owner and the fs kernel must drop it too, and so must every Worker that can
 * still run a transfer on it:
 *
 * - The maker moves bytes without asking the kernel, on the thread that makes its pipes, so it
 *   cannot be inside a transfer when it uses the buffer again.
 * - An image started with an end also moves bytes without asking. Another of its threads may close
 *   the descriptor meanwhile, so the image counts until its stop is proven, alive or not.
 * - Any other thread holds the kernel's pin on its descriptor for a transfer, and the pipe cannot
 *   close under a pin. A process that ended has no pins, so its images count until their stop is
 *   proven.
 *
 * A stop that proves nothing keeps every buffer such a Worker could hold from being used again.
 *
 * A maker out of quota waits for a return that is due. While one waits on an image that runs on, or
 * on a stop without a proof, the maker is told not to.
 */
export class PipeReturns implements PipeReturnSink {
  readonly #roots = new Map<number, RootImages>()
  readonly #pending = new Map<string, PendingReturn>()
  /** The pipes the fs kernel maps. */
  readonly #kernel = new Set<string>()

  /**
   * An image of process `pid` launches under root `root`: its Worker may map the root's pipes.
   * `inherited` names the pipes it is started with an end of.
   */
  imageMapped(
    root: number,
    image: object,
    pid: number,
    inherited: ReadonlySet<string> = NO_PIPES,
  ): void {
    const record = this.#roots.get(root) ?? { images: new Map(), pending: new Set() }
    this.#roots.set(root, record)
    const launched = { pid, inherited, stop: ImageStop.NONE }
    record.images.set(image, launched)
    for (const entry of record.pending) {
      if (!mayTouch(entry.pipe, launched)) continue
      entry.images.set(image, launched)
      this.#updateHold(entry)
    }
  }

  /** A process of the root has ended: its Workers are about to be stopped, so a hold may end. */
  processEnded(root: number): void {
    for (const entry of this.#roots.get(root)?.pending ?? [])
      if (entry.held) this.#updateHold(entry)
  }

  /** The image's Workers are being stopped. */
  imageStopping(root: number, image: object): void {
    this.#setStop(root, image, ImageStop.BEGUN)
  }

  /** The image was stopped, and nothing will prove it. */
  imageUnproven(root: number, image: object): void {
    this.#setStop(root, image, ImageStop.UNPROVEN)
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
    const images = new Map<object, LaunchedImage>()
    for (const [image, launched] of record.images)
      if (mayTouch(pipe, launched)) images.set(image, launched)
    const kernelHolds = this.#kernel.has(pipe.id)
    const entry = { root, pipe, images, held: false, ownerHolds: true, kernelHolds }
    record.pending.add(entry)
    this.#pending.set(pipe.id, entry)
    this.#updateHold(entry)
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

  #setStop(root: number, image: object, stop: ImageStop): void {
    const record = this.#roots.get(root)
    const launched = record?.images.get(image)
    if (!record || !launched) return
    launched.stop = stop
    for (const entry of record.pending) if (entry.images.has(image)) this.#updateHold(entry)
  }

  /** Tell the maker whether the return is due once the Workers being stopped have stopped. */
  #updateHold(entry: PendingReturn): void {
    const held = Array.from(entry.images.values()).some((image) => staysMapped(entry.pipe, image))
    if (held === entry.held) return
    entry.held = held
    const move = held ? holdPipeBuffer : expectPipeBuffer
    move(entry.pipe, entry.pipe.wake)
  }

  #settle(entry: PendingReturn): void {
    if (entry.ownerHolds || entry.kernelHolds || entry.images.size) return this.#updateHold(entry)
    this.#pending.delete(entry.pipe.id)
    this.#roots.get(entry.root)?.pending.delete(entry)
    returnPipeBuffer(entry.pipe, entry.pipe.wake)
  }
}

/** The pipes among the descriptors an image is started with. */
export function inheritedPipes(tokens: readonly unknown[]): ReadonlySet<string> {
  return new Set(tokens.filter(isWorkerPipeDescriptorToken).map(({ endpoint }) => endpoint.id))
}

function mayTouch(pipe: PipeSharedHandle, { pid, inherited }: LaunchedImage): boolean {
  return inherited.has(pipe.id) || ended(pipe, pid)
}

/** Whether the image may map the pipe for any time. One whose process ended is about to be stopped. */
function staysMapped(pipe: PipeSharedHandle, { pid, stop }: LaunchedImage): boolean {
  if (stop === ImageStop.NONE) return !ended(pipe, pid)
  return stop === ImageStop.UNPROVEN
}

/** Whether process `pid` of the pipe's root has ended. Its registry row goes when it is reaped. */
function ended(pipe: PipeSharedHandle, pid: number): boolean {
  const registry = attachPipePublicationRegistry(pipe.registry)
  // Without PID enrollment every image may still hold a copy, even without a startup token.
  return registry.local || registry.isRevoked(pid)
}
