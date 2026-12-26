import type { Dictionary } from "./lowering.js"
import type { SurfaceTarget } from "./replay.js"
import type { CompletionOwner } from "./completions.js"
import { gpuStream } from "./generated/tables.js"
import { FrameSlot } from "./frame-slot.js"
import {
  ServiceMessageType,
  type GpuBindingRequest,
  type DisplayPresentationTarget,
} from "../display/service-protocol.js"
import {
  NO_PRESENT_TICKET,
  PresentMode,
  GPU_SURFACE_LIMIT,
  GpuCallError,
  GpuResourceError,
  type Handle,
} from "./protocol.js"
import { EINVAL } from "../../core/control/errno.js"

const MAX_GPU_SURFACE_DIM = 4096
const MAX_GPU_SURFACE_IMAGE_BYTES = 256 * 1024 * 1024
const GPU_SURFACE_USAGE_COPY_DST = 2
const GPU_SURFACE_USAGE_COPY_SRC = 1
const AcquireStatus = gpuStream.enums["enum.surface_get_current_texture_status"]
const MAX_TICKET = 0xffffffff
/** Formats a stable frame can be copied into a canvas with; configure() accepts exactly these. */
const PRESENTATION_FORMATS: readonly GPUTextureFormat[] = [
  "bgra8unorm",
  "rgba8unorm",
  "rgba16float",
]
const PRESENTATION_ALPHA_MODES: readonly GPUCanvasAlphaMode[] = ["opaque", "premultiplied"]
/** Frame-texture usages valid for every presentation format (bgra8unorm storage needs a feature). */
const PRESENTATION_USAGES = [
  "copy_src",
  "copy_dst",
  "texture_binding",
  "render_attachment",
] as const
const PRESENT_MODES: readonly PresentMode[] = [PresentMode.fifo, PresentMode.mailbox]
/** Logical images of a surface: the guest's frame, the private canvas, the visible image and the
 * frames that wait. Physical driver overhead is not promised. */
const FIFO_IMAGES = 4
const MAILBOX_IMAGES = 5
const WIDEST_PIXEL_BYTES = 8
const PIXEL_BYTES = new Map<GPUTextureFormat, number>([
  ["bgra8unorm", 4],
  ["rgba8unorm", 4],
  ["rgba16float", WIDEST_PIXEL_BYTES],
])

/**
 * Surface capabilities in browser terms. webgpu.h orders formats by preference, so the browser's
 * preferred canvas format leads and presents without a format conversion.
 */
export function surfaceCapabilities(preferred: unknown) {
  const leading = PRESENTATION_FORMATS.find((format) => format === preferred)
  if (!leading) throw new GpuCallError("Unsupported preferred canvas format")
  return {
    usages: PRESENTATION_USAGES,
    formats: [leading].concat(PRESENTATION_FORMATS.filter((format) => format !== leading)),
    alphaModes: PRESENTATION_ALPHA_MODES,
    presentModes: PRESENT_MODES,
  }
}

interface Binding {
  readonly id: number
  readonly resizeGeneration?: number
  lastTicket: number
}

interface Frame {
  readonly texture: GPUTexture
}

export interface SurfaceReference {
  readonly id: number
  readonly key: number
  readonly binding: Binding
  readonly handle: Handle
}

export interface Presenter {
  readonly owner: SurfaceConnection
  readonly reference: SurfaceReference
  readonly device: GPUDevice
  readonly canvas: OffscreenCanvas
  readonly context: GPUCanvasContext
  readonly configuration: GPUTextureDescriptor
  readonly width: number
  readonly height: number
  readonly detachFrame: () => void
  readonly detachCleanup: () => void
  frame: Frame | undefined
  readonly slot: FrameSlot
  readonly loss: { lost: boolean }
  cleanup: { readonly kind: "live" } | { readonly kind: "failed"; readonly error: unknown }
}

/**
 * Active WebGPU surface bindings only. Owns private WebGPU OffscreenCanvases, stable frame
 * textures, and the 16-surface GPU binding cap — never visible canvases or frame ticks.
 */
export class GpuSurfaces {
  readonly #presenters = new Map<number, Presenter>()
  readonly #reserved = new Set<number>()
  readonly #counts = { frameTexturesCreated: 0, presents: 0 }

  constructor(readonly presentation: DisplayPresentationTarget) {}

  reserve(id: number): boolean {
    if (this.#reserved.has(id) || this.#presenters.has(id) || !this.available(id)) return false
    this.#reserved.add(id)
    return true
  }

  release(id: number): void {
    this.#reserved.delete(id)
  }

  available(id: number): boolean {
    if (this.#reserved.has(id) || this.#presenters.has(id)) return true
    return this.bindingCount < GPU_SURFACE_LIMIT
  }

  get bindingCount(): number {
    let count = this.#reserved.size
    for (const id of this.#presenters.keys()) if (!this.#reserved.has(id)) count++
    return count
  }

  presenter(id: number): Presenter | undefined {
    return this.#presenters.get(id)
  }

  setPresenter(id: number, presenter: Presenter): void {
    if (!this.available(id)) throw new GpuResourceError("GPU surface binding limit")
    this.#presenters.set(id, presenter)
  }

  dropPresenter(id: number, expected?: Presenter): void {
    const presenter = this.#presenters.get(id)
    if (!presenter) return
    if (expected && presenter !== expected) return
    if (presenter.cleanup.kind === "failed") throw presenter.cleanup.error
    try {
      presenter.slot.drop()
      presenter.frame?.texture.destroy()
      presenter.frame = undefined
      presenter.context.unconfigure()
      presenter.detachFrame()
      presenter.detachCleanup()
      this.#presenters.delete(id)
    } catch (error) {
      presenter.cleanup = { kind: "failed", error }
      throw error
    }
  }

  connection(ids: readonly number[], completions: CompletionOwner): SurfaceConnection {
    return new SurfaceConnection(this, ids, completions, this.#counts)
  }

  snapshot() {
    let frameTexturesLive = 0
    for (const presenter of this.#presenters.values()) {
      if (presenter.frame) frameTexturesLive++
    }
    return {
      ...this.#counts,
      gpuBindings: this.bindingCount,
      presentCanvasesLive: this.#presenters.size,
      frameTexturesLive,
    }
  }
}

export class SurfaceConnection implements SurfaceTarget {
  readonly #references = new Set<SurfaceReference>()
  readonly #allowed = new Map<number, Binding>()
  /** The surfaces that may show a picture of this connection. */
  readonly #painted = new Set<number>()
  #live = true
  readonly #sink: { owner: CompletionOwner | undefined }

  constructor(
    readonly surfaceOwner: GpuSurfaces,
    ids: readonly number[],
    readonly completions: CompletionOwner,
    readonly counts: { frameTexturesCreated: number; presents: number },
  ) {
    for (const id of ids) this.#allowed.set(id, { id, lastTicket: NO_PRESENT_TICKET })
    this.#sink = { owner: completions }
  }

  binding(request: GpuBindingRequest, reply: (ok: boolean) => void): void {
    const { binding, id, resizeGeneration } = request
    const current = this.#allowed.get(binding)
    if (!this.#live || !this.surfaceOwner.presentation.isLive(id)) return reply(false)
    if (request.type === ServiceMessageType.gpuBind) {
      if (current || !this.surfaceOwner.reserve(id)) return reply(false)
      this.#allowed.set(binding, { id, resizeGeneration, lastTicket: NO_PRESENT_TICKET })
      return reply(true)
    }
    if (!current || current.id !== id || current.resizeGeneration !== resizeGeneration)
      return reply(false)
    if (request.type === ServiceMessageType.gpuUnbind) return reply(this.remove(id))
    const presenter = this.surfaceOwner.presenter(id)
    if (!presenter || presenter.reference.binding !== current) return reply(false)
    if (request.type === ServiceMessageType.gpuAbandon)
      return reply(presenter.slot.abandon(request.ticket))
    if (request.type === ServiceMessageType.gpuCommit)
      return presenter.slot.commit(request.ticket, reply)
    reply(false)
  }

  remove(id: number): boolean {
    for (const [key, binding] of this.#allowed) {
      if (binding.id !== id) continue
      this.#allowed.delete(key)
      const presenter = this.surfaceOwner.presenter(id)
      if (presenter?.owner === this) {
        this.surfaceOwner.dropPresenter(id, presenter)
        this.completions.publish("surface-lost", 0, 0, {
          surface: { ...presenter.reference.handle },
        })
      }
      if (binding.resizeGeneration !== undefined) this.surfaceOwner.release(id)
      return true
    }
    return false
  }

  create(key: number, _label: string, result: Handle): object {
    const binding = this.#allowed.get(key)
    if (!this.#live || !binding || !this.surfaceOwner.presentation.isLive(binding.id))
      throw new GpuCallError("Surface outside grant")
    const reference: SurfaceReference = { key, id: binding.id, binding, handle: result }
    this.#references.add(reference)
    return reference
  }

  configure(surface: object, descriptor: Dictionary): void {
    const reference = this.#reference(surface)
    const config = configuration(
      descriptor,
      this.surfaceOwner.presentation.visibleBytes(reference.id),
    )
    if (
      this.#allowed.get(reference.key) !== reference.binding ||
      !this.surfaceOwner.presentation.isLive(reference.id)
    )
      throw new GpuCallError("Revoked surface binding")
    const previous = this.surfaceOwner.presenter(reference.id)
    if (previous && previous.reference !== reference)
      previous.owner.completions.publish("surface-lost", 0, 0, {
        surface: { ...previous.reference.handle },
      })
    if (previous?.reference === reference) previous.slot.cancel()
    if (previous) this.surfaceOwner.dropPresenter(reference.id)
    if (!this.surfaceOwner.available(reference.id))
      throw new GpuResourceError("GPU surface binding limit")
    const canvas = new OffscreenCanvas(config.width, config.height)
    const context = canvas.getContext("webgpu")
    if (!(context instanceof GPUCanvasContext))
      throw new GpuCallError("Standalone WebGPU canvas unavailable")
    context.configure({
      device: config.device,
      format: config.format,
      alphaMode: config.alphaMode,
      usage: GPU_SURFACE_USAGE_COPY_DST,
    })
    const texture: GPUTextureDescriptor = {
      size: [config.width, config.height],
      format: config.format,
      usage: config.usage | GPU_SURFACE_USAGE_COPY_SRC,
      viewFormats: config.viewFormats,
    }
    // Keep native validation in the guest's currently active scopes.
    config.device.createTexture(texture).destroy()
    const loss = { lost: false }
    let presenter!: Presenter
    const slot = new FrameSlot(
      config.presentMode,
      () => this.completions.state.kind === "ready",
      () => grantFrameCredit(presenter),
      (message) =>
        this.#sink.owner?.publish("present-failed", 0, -EINVAL, {
          surface: { ...reference.handle },
          message,
        }),
    )
    const detachFrame = this.surfaceOwner.presentation.registerFrameListener(reference.id, slot)
    let detachCleanup: () => void
    try {
      detachCleanup = this.surfaceOwner.presentation.registerCleanupHook(reference.id, () =>
        this.surfaceOwner.dropPresenter(reference.id, presenter),
      )
    } catch (error) {
      detachFrame()
      context.unconfigure()
      throw error
    }
    presenter = {
      owner: this,
      reference,
      device: config.device,
      canvas,
      context,
      configuration: texture,
      width: config.width,
      height: config.height,
      detachFrame,
      detachCleanup,
      frame: undefined,
      slot,
      loss,
      cleanup: { kind: "live" },
    }
    this.surfaceOwner.setPresenter(reference.id, presenter)
    const weak = new WeakRef(presenter)
    void config.device.lost.then(() => losePresenter(weak.deref()))
  }

  acquire(surface: object): ReturnType<SurfaceTarget["acquire"]> {
    const presenter = this.#presenter(surface)
    if (presenter.loss.lost) return { kind: "ready", texture: null, status: AcquireStatus.lost }
    if (!presenter.slot.available)
      return { kind: "ready", texture: null, status: AcquireStatus.timeout }
    if (!presenter.frame) {
      const texture = presenter.device.createTexture(presenter.configuration)
      this.counts.frameTexturesCreated++
      presenter.frame = { texture }
    }
    return {
      kind: "ready",
      texture: presenter.frame.texture,
      status: AcquireStatus.success_optimal,
    }
  }

  textureDestroyed(texture: object): void {
    for (const reference of this.#references) {
      const presenter = this.surfaceOwner.presenter(reference.id)
      if (presenter?.owner === this && presenter.frame?.texture === texture)
        presenter.frame = undefined
    }
  }

  present(surface: object): ReturnType<SurfaceTarget["present"]> {
    const presenter = this.#presenter(surface)
    const reference = presenter.reference
    if (!presenter.slot.available || !presenter.frame || presenter.loss.lost)
      throw new GpuCallError("No live frame")
    const binding = reference.binding
    if (binding.lastTicket === MAX_TICKET) throw new GpuCallError("Surface tickets exhausted")
    const ticket = binding.resizeGeneration === undefined ? NO_PRESENT_TICKET : ++binding.lastTicket
    const frame = presenter.frame
    presenter.frame = undefined
    presenter.slot.makeRoom()
    const device = presenter.device
    device.pushErrorScope("validation")
    device.pushErrorScope("out-of-memory")
    device.pushErrorScope("internal")
    let validation
    try {
      const encoder = device.createCommandEncoder()
      encoder.copyTextureToTexture(
        { texture: frame.texture },
        { texture: presenter.context.getCurrentTexture() },
        presenter.configuration.size,
      )
      device.queue.submit([encoder.finish()])
    } finally {
      // Pop synchronously before another record can change the device's error scopes.
      validation = Promise.all([
        device.popErrorScope(),
        device.popErrorScope(),
        device.popErrorScope(),
      ])
      void validation.catch(() => {})
      frame.texture.destroy()
    }
    const bitmap = this.surfaceOwner.presentation.stage(
      reference.id,
      presenter.canvas.transferToImageBitmap(),
      presenter.width,
      presenter.height,
      this,
    )
    this.#painted.add(reference.id)
    presenter.slot.stage(ticket, bitmap, validation)
    this.counts.presents++
    return { status: gpuStream.enums["enum.status"].success, ticket }
  }

  unconfigure(surface: object): void {
    const reference = this.#reference(surface)
    if (this.surfaceOwner.presenter(reference.id)?.reference === reference)
      this.surfaceOwner.dropPresenter(reference.id)
  }

  release(surface: object): void {
    this.unconfigure(surface)
    this.#references.delete(this.#reference(surface))
  }

  stopPublishing(): void {
    this.#sink.owner = undefined
  }

  dispose(): void {
    if (!this.#live) return
    this.stopPublishing()
    this.#live = false
    const failures: unknown[] = []
    for (const reference of this.#references) {
      try {
        if (this.surfaceOwner.presenter(reference.id)?.owner === this)
          this.surfaceOwner.dropPresenter(reference.id)
      } catch (error) {
        failures.push(error)
      }
    }
    for (const binding of this.#allowed.values()) {
      if (binding.resizeGeneration !== undefined) this.surfaceOwner.release(binding.id)
    }
    this.#allowed.clear()
    this.#references.clear()
    // Nobody paints there any more, and what stays would be a dead program's picture.
    for (const id of this.#painted) this.surfaceOwner.presentation.wipe(id, this)
    this.#painted.clear()
    if (failures.length) throw new AggregateError(failures, "GPU presenter cleanup failed")
  }

  #reference(surface: object): SurfaceReference {
    for (const reference of this.#references) {
      if (reference === surface && this.#live) return reference
    }
    throw new GpuCallError("Unknown surface reference")
  }

  #presenter(surface: object): Presenter {
    const reference = this.#reference(surface)
    const presenter = this.surfaceOwner.presenter(reference.id)
    if (!presenter || presenter.reference !== reference)
      throw new GpuCallError("Surface not configured by connection")
    return presenter
  }
}

function grantFrameCredit(presenter: Presenter): void {
  if (presenter.owner.surfaceOwner.presenter(presenter.reference.id) !== presenter) return
  presenter.owner.completions.run(() => {
    presenter.owner.completions.publish("frame-credit", 0, 0, {
      surface: { ...presenter.reference.handle },
    })
    return undefined
  })
}

function configuration(descriptor: Dictionary, visibleBytes: number) {
  const { device, width, height, format, usage, alphaMode, viewFormats, presentMode } = descriptor
  if (
    !(device instanceof GPUDevice) ||
    typeof width !== "number" ||
    typeof height !== "number" ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > MAX_GPU_SURFACE_DIM ||
    height > MAX_GPU_SURFACE_DIM
  )
    throw new GpuCallError("Invalid or excessive surface dimensions")
  const mode = PRESENT_MODES.find((value) => value === presentMode)
  if (!mode) throw new GpuCallError("Unsupported present mode")
  const presented = PRESENTATION_FORMATS.find((value) => value === format)
  const imageBytes =
    mode === PresentMode.fifo
      ? width * height * WIDEST_PIXEL_BYTES * FIFO_IMAGES
      : mailboxBytes(width * height, presented, visibleBytes)
  if (imageBytes > MAX_GPU_SURFACE_IMAGE_BYTES) throw new GpuResourceError("Surface image limit")
  if (!presented) throw new GpuCallError("Unsupported presentation format")
  const alpha = PRESENTATION_ALPHA_MODES.find((value) => value === alphaMode)
  if (typeof usage !== "number" || !alpha) throw new GpuCallError("Invalid surface configuration")
  if (!Array.isArray(viewFormats) || !viewFormats.every((value) => value === presented))
    throw new GpuCallError("Unsupported view formats")
  const formats: GPUTextureFormat[] = viewFormats
  return {
    device,
    width,
    height,
    format: presented,
    usage,
    alphaMode: alpha,
    viewFormats: formats,
    presentMode: mode,
  } satisfies {
    device: GPUDevice
    width: number
    height: number
    format: GPUTextureFormat
    usage: number
    alphaMode: GPUCanvasAlphaMode
    viewFormats: GPUTextureFormat[]
    presentMode: PresentMode
  }
}

/** FIFO budgets every format at the widest. Mailbox holds a frame more, so it counts exactly, and
 * with the image that stays visible until the first frame at the new size. */
function mailboxBytes(
  pixels: number,
  format: GPUTextureFormat | undefined,
  visibleBytes: number,
): number {
  const image = pixels * ((format && PIXEL_BYTES.get(format)) ?? WIDEST_PIXEL_BYTES)
  return image * (MAILBOX_IMAGES - 1) + Math.max(image, visibleBytes)
}

function losePresenter(presenter: Presenter | undefined): void {
  if (!presenter || presenter.owner.surfaceOwner.presenter(presenter.reference.id) !== presenter)
    return
  presenter.loss.lost = true
  presenter.slot.drop()
  presenter.owner.completions.publish("surface-lost", 0, 0, {
    surface: { ...presenter.reference.handle },
  })
}
