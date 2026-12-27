import { objectFreeze } from "../../proc/intrinsics/core.js"
import {
  DISPLAY_IMAGE_SURFACE_LIMIT,
  DISPLAY_PIXEL_MEMORY_LIMIT,
  DISPLAY_SURFACE_LIMIT,
  type DisplayShmFrame,
} from "./protocol.js"
import type {
  DisplayFrameListener,
  DisplayPresentationTarget,
  StagedGpuBitmap,
  ServiceShmUpdate,
  ServiceSurface,
} from "./service-protocol.js"
import { OutputService } from "./output-service.js"
import { ShmPresenter, type PixelMemoryAccount } from "./shm-presenter.js"

const BYTES_PER_PIXEL = 4

const SurfaceAttachmentKind = objectFreeze({
  CONTENT: "content",
  PENDING: "pending",
  ATTACHING: "attaching",
  UNAVAILABLE: "unavailable",
  ATTACHED: "attached",
  CLEANING: "cleaning",
  RETAINED: "retained",
})

const SurfacePhase = objectFreeze({
  LIVE: "live",
  DISPOSING: "disposing",
})
type SurfacePhase = (typeof SurfacePhase)[keyof typeof SurfacePhase]

export interface VisibleSurface {
  readonly id: number
  canvas: OffscreenCanvas
  context: ImageBitmapRenderingContext
  readonly frameListeners: Set<DisplayFrameListener>
  readonly cleanupHooks: Set<() => void>
  retained: boolean
  /** The connection to the graphics card whose picture is on screen. */
  painter: object | undefined
  visibleBytes: number
  width: number
  height: number
  shmTextureVersion: number
}

export interface SurfaceRebindResult {
  readonly ok: boolean
  readonly republished: boolean
  readonly retainedLost: boolean
  readonly message?: string
}

type Attachment =
  | { readonly kind: typeof SurfaceAttachmentKind.CONTENT }
  | { readonly kind: typeof SurfaceAttachmentKind.PENDING }
  | { readonly kind: typeof SurfaceAttachmentKind.ATTACHING; readonly canvas: OffscreenCanvas }
  | { readonly kind: typeof SurfaceAttachmentKind.UNAVAILABLE; readonly canvas: OffscreenCanvas }
  | { readonly kind: typeof SurfaceAttachmentKind.ATTACHED; readonly visible: VisibleSurface }
  | { readonly kind: typeof SurfaceAttachmentKind.CLEANING; readonly visible: VisibleSurface }
  | {
      readonly kind: typeof SurfaceAttachmentKind.RETAINED
      readonly visible: VisibleSurface
      readonly error: unknown
    }

interface SurfaceEntry {
  readonly imageId: number | undefined
  phase: SurfacePhase
  attachment: Attachment
}

export interface CanceledRevision {
  readonly group: number
  readonly revision: number
}

interface StagedSurfaceFrame {
  readonly id: number
  readonly bitmap: ImageBitmap
  readonly width: number
  readonly height: number
  readonly bytes: number
  readonly textureVersion: number
}

export interface DisplaySurfacesOptions {
  readonly suppressTransfer?: boolean
  readonly accepting?: () => boolean
  readonly wake?: () => void
  readonly pixelMemoryLimit?: number
  readonly createScratchCanvas?: (width: number, height: number) => OffscreenCanvas
}

/**
 * Single display-owned registry of visible transferred OffscreenCanvas instances,
 * ImageBitmapRenderingContext ownership, software ceilings, pixel memory accounting,
 * SHM presentation, frame clock ticks, and rAF revision staging/latching.
 */
export class DisplaySurfaces {
  readonly outputs: OutputService
  readonly #entries = new Map<number, SurfaceEntry>()
  readonly #imageCounts = new Map<number, number>()
  readonly #staged = new Map<number, Map<number, StagedSurfaceFrame[]>>()
  readonly #suppressTransfer: boolean
  readonly #accepting: () => boolean
  readonly #wake: () => void
  readonly #memoryLimit: number
  readonly #presenter: ShmPresenter
  #memoryUsed = 0
  #visibleBytes = 0
  #stagedBytes = 0
  #latches = 0
  #clearedVisible = false

  constructor(options: DisplaySurfacesOptions = {}) {
    this.#suppressTransfer = options.suppressTransfer ?? false
    this.#accepting = options.accepting ?? (() => true)
    this.#wake = options.wake ?? (() => {})
    this.#memoryLimit = options.pixelMemoryLimit ?? DISPLAY_PIXEL_MEMORY_LIMIT
    if (!Number.isSafeInteger(this.#memoryLimit) || this.#memoryLimit < 0)
      throw new RangeError("Invalid display pixel memory limit")
    const account: PixelMemoryAccount = {
      get used() {
        return memoryUsed()
      },
      limit: this.#memoryLimit,
      reserve: (bytes, protectedSurfaceId) => this.#reserveMemory(bytes, protectedSurfaceId),
      release: (bytes) => this.#releaseMemory(bytes),
    }
    const memoryUsed = () => this.#memoryUsed
    this.outputs = new OutputService({
      account,
      register: (id, imageId) => {
        this.register(id, imageId)
        this.#entries.get(id)!.attachment = { kind: SurfaceAttachmentKind.CONTENT }
      },
      remove: (id) => this.dispose(id),
      wake: this.#wake,
    })
    this.#presenter = new ShmPresenter({
      memory: account,
      createCanvas: options.createScratchCanvas,
    })
  }

  register(id: number, imageId?: number): void {
    if (!Number.isInteger(id) || id < 1 || id > 0xffffffff)
      throw new Error("Invalid surface identity")
    if (imageId !== undefined && (!Number.isSafeInteger(imageId) || imageId < 1))
      throw new RangeError("Invalid surface image identity")
    if (!this.#accepting() || this.#entries.has(id) || this.#entries.size >= DISPLAY_SURFACE_LIMIT)
      throw new Error("Duplicate or excessive display surface")
    if (imageId !== undefined) {
      const count = this.#imageCounts.get(imageId) ?? 0
      if (count >= DISPLAY_IMAGE_SURFACE_LIMIT) throw new RangeError("Image display surface limit")
      this.#imageCounts.set(imageId, count + 1)
    }
    this.#entries.set(id, {
      imageId,
      phase: SurfacePhase.LIVE,
      attachment: { kind: SurfaceAttachmentKind.PENDING },
    })
  }

  get(id: number): VisibleSurface | undefined {
    const entry = this.#entries.get(id)
    if (
      entry?.phase !== SurfacePhase.LIVE ||
      entry.attachment.kind !== SurfaceAttachmentKind.ATTACHED
    )
      return undefined
    return entry.attachment.visible
  }

  /** Native-resource inspection remains available during invalidation and failed cleanup. */
  resource(id: number): VisibleSurface | undefined {
    const attachment = this.#entries.get(id)?.attachment
    if (!attachment || !("visible" in attachment)) return undefined
    return attachment.visible
  }

  imageIdOf(id: number): number | undefined {
    return this.#entries.get(id)?.imageId
  }

  attach(surfaces: readonly ServiceSurface[]): void {
    const failures: unknown[] = []
    for (const surface of surfaces) {
      try {
        this.#attach(surface)
      } catch (error) {
        failures.push(error)
      }
    }
    if (failures.length) throw new AggregateError(failures, "Surface attachment failed")
  }

  #attach(surface: ServiceSurface): void {
    if (surface.canvas === undefined) {
      if (!this.get(surface.id)) throw new Error("Unknown transferred surface")
      return
    }
    const entry = this.#entries.get(surface.id)
    if (!entry || entry.phase !== SurfacePhase.LIVE || !this.#accepting())
      throw new Error("Unknown transferred surface")
    if (entry.attachment.kind !== SurfaceAttachmentKind.PENDING)
      throw new Error("Duplicate surface")
    const canvas = surface.canvas
    entry.attachment = { kind: SurfaceAttachmentKind.ATTACHING, canvas }
    try {
      this.#attachContext(surface.id, entry, canvas)
    } finally {
      this.#finishAttachment(surface.id, entry)
    }
    if (!this.get(surface.id)) throw new Error("Surface unavailable")
  }

  #finishAttachment(id: number, entry: SurfaceEntry): void {
    if (entry.phase === SurfacePhase.DISPOSING && this.#entries.get(id) === entry)
      this.invalidate(id)
    this.#wake()
  }

  #attachContext(id: number, entry: SurfaceEntry, canvas: OffscreenCanvas): void {
    let context: ImageBitmapRenderingContext | null
    try {
      context = canvas.getContext("bitmaprenderer")
      if (!context) throw new Error("Bitmap renderer unavailable")
    } catch (error) {
      entry.attachment = { kind: SurfaceAttachmentKind.UNAVAILABLE, canvas }
      throw error
    }
    entry.attachment = {
      kind: SurfaceAttachmentKind.ATTACHED,
      visible: {
        id,
        canvas,
        context,
        frameListeners: new Set(),
        cleanupHooks: new Set(),
        retained: false,
        painter: undefined,
        visibleBytes: 0,
        width: 0,
        height: 0,
        shmTextureVersion: 0,
      },
    }
    if (entry.phase === SurfacePhase.LIVE && this.#accepting()) return
    entry.phase = SurfacePhase.DISPOSING
    this.#cleanup(id, entry)
  }

  /** Scoped presentation target handed to GPU replay (never exposes OffscreenCanvas or context). */
  presentationTarget(): DisplayPresentationTarget {
    return Object.freeze({
      isLive: (id: number) => this.get(id) !== undefined,
      visibleBytes: (id: number) => this.get(id)?.visibleBytes ?? 0,
      stage: (id: number, bitmap: ImageBitmap, width: number, height: number, painter: object) =>
        this.#stageGpuBitmap(id, bitmap, width, height, painter),
      wipe: (id: number, painter: object) => this.#wipe(id, painter),
      registerFrameListener: (id: number, listener: DisplayFrameListener) =>
        this.#registerFrameListener(id, listener),
      registerCleanupHook: (id: number, cleanup: () => void) =>
        this.#registerCleanupHook(id, cleanup),
    })
  }

  #registerFrameListener(id: number, listener: DisplayFrameListener): () => void {
    const visible = this.get(id)
    if (!visible) throw new Error("Surface unavailable for frame listener")
    visible.frameListeners.add(listener)
    return () => {
      visible.frameListeners.delete(listener)
    }
  }

  #registerCleanupHook(id: number, cleanup: () => void): () => void {
    const visible = this.get(id)
    if (!visible) throw new Error("Surface unavailable for cleanup hook")
    visible.cleanupHooks.add(cleanup)
    return () => {
      visible.cleanupHooks.delete(cleanup)
    }
  }

  #wipe(id: number, painter: object): void {
    const visible = this.get(id)
    if (visible?.painter !== painter) return
    clearContextQuietly(visible.context)
    this.#wasCleared(visible)
  }

  #wasCleared(visible: VisibleSurface): void {
    visible.painter = undefined
    this.#clearedVisible = true
    this.#zeroRetained(visible)
  }

  #stageGpuBitmap(
    id: number,
    bitmap: ImageBitmap,
    width: number,
    height: number,
    painter: object,
  ): StagedGpuBitmap {
    const bytes = width * height * BYTES_PER_PIXEL
    try {
      this.#reserveMemory(bytes, id)
    } catch (error) {
      bitmap.close()
      throw error
    }
    this.#stagedBytes += bytes
    const release = () => {
      this.#stagedBytes -= bytes
      this.#releaseMemory(bytes)
    }
    return {
      publish: () => {
        release()
        this.presentBitmap(id, bitmap, width, height, painter)
      },
      discard: () => {
        release()
        bitmap.close()
      },
    }
  }

  presentBitmap(
    id: number,
    bitmap: ImageBitmap,
    width: number,
    height: number,
    painter?: object,
  ): void {
    const visible = this.get(id)
    if (!visible) {
      bitmap.close()
      throw new Error("Surface unavailable for presentation")
    }
    if (this.#suppressTransfer) {
      bitmap.close()
      return
    }
    this.#installBitmap(visible, bitmap, width, height)
    visible.painter = painter
    visible.shmTextureVersion = 0
    this.#presenter.releaseSurface(id)
  }

  presentShm(id: number, frame: DisplayShmFrame): void {
    const visible = this.get(id)
    if (!visible) throw new Error("Surface unavailable for SHM presentation")
    const bitmap = this.#presenter.render(id, frame, {
      requireComplete: this.#hasUnlatchedSurface(id),
    })
    if (this.#suppressTransfer) {
      bitmap.close()
      return
    }
    try {
      this.#installBitmap(visible, bitmap, frame.width, frame.height)
    } catch (error) {
      this.#presenter.invalidateSurface(id)
      throw error
    }
    visible.shmTextureVersion = this.#presenter.textureVersion(id)
  }

  /** Synchronously swap a live surface's visible OffscreenCanvas sink and republish retained pixels. */
  rebindSink(id: number, newCanvas: OffscreenCanvas): SurfaceRebindResult {
    const entry = this.#entries.get(id)
    if (
      !entry ||
      entry.phase !== SurfacePhase.LIVE ||
      entry.attachment.kind !== SurfaceAttachmentKind.ATTACHED ||
      !this.#accepting()
    ) {
      return rebindFailure("Surface unavailable")
    }
    const visible = entry.attachment.visible
    if (visible.canvas === newCanvas) {
      return rebindFailure("Surface already bound to canvas")
    }
    let newContext: ImageBitmapRenderingContext | null
    try {
      newContext = newCanvas.getContext("bitmaprenderer")
      if (!newContext) return rebindFailure("Bitmap renderer unavailable")
    } catch (error) {
      return rebindFailure(errorMessage(error))
    }
    if (!this.#isLiveEntry(id, entry)) {
      clearContextQuietly(newContext)
      return rebindFailure("Surface unavailable")
    }
    const hasRetained = visible.retained && visible.width > 0 && visible.height > 0
    if (hasRetained) {
      const resizeError = resizeCanvas(newCanvas, visible.width, visible.height)
      if (resizeError !== undefined) return rebindFailure(resizeError)
    }
    if (!this.#isLiveEntry(id, entry)) {
      clearContextQuietly(newContext)
      return rebindFailure("Surface unavailable")
    }
    return this.#completeRebind(id, entry, visible, newCanvas, newContext, hasRetained)
  }

  #completeRebind(
    id: number,
    entry: SurfaceEntry,
    visible: VisibleSurface,
    newCanvas: OffscreenCanvas,
    newContext: ImageBitmapRenderingContext,
    hasRetained: boolean,
  ): SurfaceRebindResult {
    if (hasRetained && !visible.retained) {
      return this.#swapAfterReentrantUnmap(visible, newCanvas, newContext, false)
    }
    const carry =
      hasRetained && !this.#suppressTransfer
        ? this.#carryRetained(id, entry, visible, newCanvas, newContext)
        : { ok: true, republished: false, retainedLost: false, swapped: false }
    if (!carry.ok || carry.swapped) {
      return {
        ok: carry.ok,
        republished: carry.republished,
        retainedLost: carry.retainedLost,
        ...(carry.message !== undefined ? { message: carry.message } : {}),
      }
    }
    if (!this.#isLiveEntry(id, entry)) {
      clearContextQuietly(newContext)
      if (carry.republished) this.#clearedVisible = true
      return rebindFailure("Surface unavailable")
    }
    if (hasRetained && !visible.retained) {
      return this.#swapAfterReentrantUnmap(visible, newCanvas, newContext, carry.republished)
    }
    const oldContext = visible.context
    visible.canvas = newCanvas
    visible.context = newContext
    if (carry.retainedLost) this.#zeroRetained(visible)
    if (hasRetained) {
      clearContextQuietly(oldContext)
      this.#clearedVisible = true
    }
    return { ok: true, republished: carry.republished, retainedLost: carry.retainedLost }
  }

  #carryRetained(
    id: number,
    entry: SurfaceEntry,
    visible: VisibleSurface,
    newCanvas: OffscreenCanvas,
    newContext: ImageBitmapRenderingContext,
  ): SurfaceRebindResult & { readonly swapped: boolean } {
    const { bitmap, oldContextEmptied } = this.#extractRetained(id, visible)
    if (!this.#isLiveEntry(id, entry)) {
      if (bitmap) closeBitmapQuietly(bitmap)
      clearContextQuietly(newContext)
      return { ...rebindFailure("Surface unavailable"), swapped: false }
    }
    if (!visible.retained) {
      if (bitmap) closeBitmapQuietly(bitmap)
      return {
        ...this.#swapAfterReentrantUnmap(visible, newCanvas, newContext, false),
        swapped: true,
      }
    }
    return {
      ...this.#installRebindBitmap(id, entry, visible, newContext, bitmap, oldContextEmptied),
      swapped: false,
    }
  }

  #swapAfterReentrantUnmap(
    visible: VisibleSurface,
    newCanvas: OffscreenCanvas,
    newContext: ImageBitmapRenderingContext,
    republished: boolean,
  ): SurfaceRebindResult {
    clearContextQuietly(newContext)
    if (republished) this.#clearedVisible = true
    visible.canvas = newCanvas
    visible.context = newContext
    this.#zeroRetained(visible)
    return { ok: true, republished: false, retainedLost: false }
  }

  #extractRetained(
    id: number,
    visible: VisibleSurface,
  ): { bitmap: ImageBitmap | undefined; oldContextEmptied: boolean } {
    const extracted = extractVisibleBitmap(visible.canvas)
    let bitmap = extracted.bitmap
    if (!bitmap && this.#canReexportShm(id, visible)) {
      bitmap = this.#presenter.reexport(id, visible.width, visible.height) ?? undefined
    }
    return { bitmap, oldContextEmptied: extracted.emptied }
  }

  #installRebindBitmap(
    id: number,
    entry: SurfaceEntry,
    visible: VisibleSurface,
    newContext: ImageBitmapRenderingContext,
    bitmap: ImageBitmap | undefined,
    oldContextEmptied: boolean,
  ): SurfaceRebindResult {
    if (!bitmap) return { ok: true, republished: false, retainedLost: true }
    try {
      newContext.transferFromImageBitmap(bitmap)
      return { ok: true, republished: true, retainedLost: false }
    } catch (error) {
      this.#rollbackFailedInstall(id, entry, visible, bitmap, oldContextEmptied)
      return rebindFailure(errorMessage(error))
    }
  }

  #rollbackFailedInstall(
    id: number,
    entry: SurfaceEntry,
    visible: VisibleSurface,
    bitmap: ImageBitmap,
    oldContextEmptied: boolean,
  ): void {
    if (!oldContextEmptied || !this.#isLiveEntry(id, entry) || !visible.retained) {
      closeBitmapQuietly(bitmap)
      return
    }
    if (bitmap.width > 0 && bitmap.height > 0 && transferBitmapQuietly(visible.context, bitmap)) {
      return
    }
    closeBitmapQuietly(bitmap)
    if (!this.#isLiveEntry(id, entry) || !visible.retained) return
    if (this.#restoreFromShm(id, visible)) return
    if (!this.#isLiveEntry(id, entry) || !visible.retained) return
    clearContextQuietly(visible.context)
    this.#clearedVisible = true
    this.#zeroRetained(visible)
  }

  #restoreFromShm(id: number, visible: VisibleSurface): boolean {
    if (!this.#canReexportShm(id, visible)) return false
    const reexported = this.#presenter.reexport(id, visible.width, visible.height)
    if (!reexported) return false
    if (transferBitmapQuietly(visible.context, reexported)) return true
    closeBitmapQuietly(reexported)
    return false
  }

  #isLiveEntry(id: number, entry: SurfaceEntry): boolean {
    return (
      this.#entries.get(id) === entry &&
      entry.phase === SurfacePhase.LIVE &&
      entry.attachment.kind === SurfaceAttachmentKind.ATTACHED &&
      this.#accepting()
    )
  }

  #canReexportShm(id: number, visible: VisibleSurface): boolean {
    return (
      visible.shmTextureVersion !== 0 &&
      this.#presenter.textureVersion(id) === visible.shmTextureVersion &&
      !this.#hasUnlatchedSurface(id)
    )
  }

  #zeroRetained(visible: VisibleSurface): void {
    visible.retained = false
    visible.width = 0
    visible.height = 0
    visible.shmTextureVersion = 0
    this.#releaseVisibleBytes(visible)
  }

  stageShmRevision(group: number, revision: number, updates: readonly ServiceShmUpdate[]): void {
    validateGroupRevision(group, revision)
    for (const update of updates) {
      if (!this.get(update.id)) throw new Error(`Surface ${update.id} unavailable for staging`)
    }
    const staged: StagedSurfaceFrame[] = []
    const batchIds = new Set<number>()
    try {
      for (const update of updates) {
        const requireComplete = this.#hasUnlatchedSurface(update.id) || batchIds.has(update.id)
        staged.push(this.#renderStagedUpdate(update, requireComplete))
        batchIds.add(update.id)
      }
    } catch (error) {
      for (const item of staged) this.#presenter.invalidateSurface(item.id)
      this.#discardStagedList(staged)
      throw error
    }
    const revisions = this.#ensureGroupRevisions(group)
    const prior = revisions.get(revision)
    if (prior) {
      const activeIds = new Set(staged.map((item) => item.id))
      this.#invalidateUnselected(prior, activeIds)
      this.#discardStagedList(prior)
    }
    revisions.set(revision, staged)
  }

  #hasUnlatchedSurface(id: number): boolean {
    for (const revisions of this.#staged.values()) {
      for (const list of revisions.values()) {
        if (list.some((item) => item.id === id)) return true
      }
    }
    return false
  }

  #renderStagedUpdate(update: ServiceShmUpdate, requireComplete: boolean): StagedSurfaceFrame {
    const bytes = update.frame.width * update.frame.height * BYTES_PER_PIXEL
    const bitmap = this.#presenter.render(update.id, update.frame, { requireComplete })
    const textureVersion = this.#presenter.textureVersion(update.id)
    try {
      this.#reserveMemory(bytes, update.id)
    } catch (error) {
      bitmap.close()
      this.#presenter.invalidateSurface(update.id)
      throw error
    }
    this.#stagedBytes += bytes
    return {
      id: update.id,
      bitmap,
      width: update.frame.width,
      height: update.frame.height,
      bytes,
      textureVersion,
    }
  }

  #ensureGroupRevisions(group: number): Map<number, StagedSurfaceFrame[]> {
    let revisions = this.#staged.get(group)
    if (!revisions) {
      revisions = new Map()
      this.#staged.set(group, revisions)
    }
    return revisions
  }

  /**
   * Latch a page-selected ready revision for `group`. Resizes visible backing and installs
   * staged bitmaps ONLY here, discarding any superseded older staged revisions for `group`.
   */
  latchRevision(group: number, revision: number): void {
    const revisions = this.#staged.get(group)
    const selected = revisions?.get(revision)
    if (!revisions || !selected) throw new Error("Staged revision unavailable for latch")
    revisions.delete(revision)
    const selectedIds = new Set(selected.map((item) => item.id))
    for (const [candidate, list] of Array.from(revisions)) {
      if (candidate >= revision) continue
      revisions.delete(candidate)
      this.#invalidateUnselected(list, selectedIds)
      this.#discardStagedList(list)
    }
    if (revisions.size === 0) this.#staged.delete(group)
    this.#installSelectedRevision(selected)
    this.#latches++
  }

  #installSelectedRevision(selected: readonly StagedSurfaceFrame[]): void {
    if (selected.some((item) => !this.get(item.id))) {
      for (const item of selected) this.#presenter.invalidateSurface(item.id)
      this.#discardStagedList(selected)
      throw new Error("Surface unavailable for revision latch")
    }
    for (let index = 0; index < selected.length; index++) {
      const item = selected[index]!
      this.#stagedBytes -= item.bytes
      this.#releaseMemory(item.bytes)
      const visible = this.get(item.id)
      if (!visible) {
        item.bitmap.close()
        this.#abortRemainingLatch(selected, index + 1)
        throw new Error(`Surface ${item.id} unavailable for revision latch`)
      }
      if (this.#suppressTransfer) {
        item.bitmap.close()
        continue
      }
      try {
        this.#installBitmap(visible, item.bitmap, item.width, item.height)
      } catch (error) {
        this.#presenter.invalidateSurface(item.id)
        this.#abortRemainingLatch(selected, index + 1)
        throw error
      }
      if (this.#presenter.textureVersion(item.id) !== item.textureVersion) {
        visible.shmTextureVersion = 0
        this.#presenter.invalidateSurface(item.id)
      } else {
        visible.shmTextureVersion = item.textureVersion
      }
    }
  }

  #abortRemainingLatch(selected: readonly StagedSurfaceFrame[], startIndex: number): void {
    for (let index = startIndex; index < selected.length; index++) {
      const item = selected[index]!
      this.#presenter.invalidateSurface(item.id)
      this.#discardStagedItem(item)
    }
  }

  unmap(id: number): CanceledRevision[] {
    const canceled = this.cancelStagedForSurface(id)
    const visible = this.get(id)
    if (!visible) return canceled
    for (const listener of visible.frameListeners) listener.cancel()
    this.#presenter.releaseSurface(id)
    visible.context.transferFromImageBitmap(null)
    this.#wasCleared(visible)
    return canceled
  }

  consumeVisibleClear(): boolean {
    const cleared = this.#clearedVisible
    this.#clearedVisible = false
    return cleared
  }

  cancelStagedForSurface(surfaceId: number): CanceledRevision[] {
    const canceled: CanceledRevision[] = []
    for (const [group, revisions] of Array.from(this.#staged)) {
      this.#cancelGroupRevisionsForSurface(group, revisions, surfaceId, canceled)
      if (revisions.size === 0) this.#staged.delete(group)
    }
    return canceled
  }

  tick(): void {
    for (const id of this.#entries.keys()) {
      const visible = this.get(id)
      if (!visible) continue
      for (const listener of Array.from(visible.frameListeners)) listener.onFrameTick()
    }
  }

  invalidate(id: number): boolean {
    const entry = this.#entries.get(id)
    if (!entry) return false
    entry.phase = SurfacePhase.DISPOSING
    this.cancelStagedForSurface(id)
    if (
      entry.attachment.kind === SurfaceAttachmentKind.PENDING ||
      entry.attachment.kind === SurfaceAttachmentKind.UNAVAILABLE
    ) {
      this.#deleteEntry(id, entry)
      return false
    }
    return true
  }

  invalidateAll(): void {
    this.outputs.dispose()
    for (const id of Array.from(this.#entries.keys())) this.invalidate(id)
  }

  dispose(id: number): boolean {
    const entry = this.#entries.get(id)
    if (!entry) return true
    entry.phase = SurfacePhase.DISPOSING
    this.cancelStagedForSurface(id)
    if (!this.#cleanup(id, entry)) return false
    this.#deleteEntry(id, entry)
    return true
  }

  #cleanup(id: number, entry: SurfaceEntry): boolean {
    const attachment = entry.attachment
    if (
      attachment.kind === SurfaceAttachmentKind.ATTACHING ||
      attachment.kind === SurfaceAttachmentKind.CLEANING
    )
      return false
    if (attachment.kind === SurfaceAttachmentKind.RETAINED) throw attachment.error
    if (attachment.kind !== SurfaceAttachmentKind.ATTACHED) return true
    const visible = attachment.visible
    entry.attachment = { kind: SurfaceAttachmentKind.CLEANING, visible }
    try {
      for (const hook of Array.from(visible.cleanupHooks)) hook()
      visible.frameListeners.clear()
      this.#presenter.releaseSurface(id)
      visible.context.transferFromImageBitmap(null)
      this.#clearedVisible = true
      this.#zeroRetained(visible)
      entry.attachment = { kind: SurfaceAttachmentKind.PENDING }
      return true
    } catch (error) {
      entry.attachment = { kind: SurfaceAttachmentKind.RETAINED, visible, error }
      throw error
    }
  }

  disposeAll(): void {
    this.invalidateAll()
    for (const [group, revisions] of Array.from(this.#staged)) {
      for (const list of revisions.values()) this.#discardStagedList(list)
      this.#staged.delete(group)
    }
    for (const id of Array.from(this.#entries.keys())) {
      try {
        this.dispose(id)
      } catch {
        // The entry retains the actual native resources and original cleanup error.
      }
    }
    this.#presenter.dispose()
  }

  get active(): boolean {
    for (const entry of this.#entries.values()) {
      if (
        entry.attachment.kind === SurfaceAttachmentKind.ATTACHING ||
        entry.attachment.kind === SurfaceAttachmentKind.CLEANING
      )
        return true
    }
    return false
  }

  get failures(): unknown[] {
    const failures: unknown[] = []
    for (const entry of this.#entries.values()) {
      if (entry.attachment.kind === SurfaceAttachmentKind.RETAINED)
        failures.push(entry.attachment.error)
    }
    return failures
  }

  snapshot() {
    const values = Array.from(this.#entries.keys(), (id) => this.resource(id)).filter(
      (visible) => visible !== undefined,
    )
    let stagedRevisions = 0
    for (const revisions of this.#staged.values()) stagedRevisions += revisions.size
    return {
      registeredSurfaces: this.#entries.size,
      surfaces: values.length,
      retainedBitmaps: values.filter((surface) => surface.retained).length,
      pixelMemoryBytes: this.#memoryUsed,
      visiblePixelBytes: this.#visibleBytes,
      stagedPixelBytes: this.#stagedBytes,
      stagedRevisions,
      latches: this.#latches,
      ...this.#presenter.snapshot(),
    }
  }

  #installBitmap(
    visible: VisibleSurface,
    bitmap: ImageBitmap,
    width: number,
    height: number,
  ): void {
    const nextBytes = width * height * BYTES_PER_PIXEL
    const delta = nextBytes - visible.visibleBytes
    let reserved = false
    try {
      if (delta > 0) {
        this.#reserveMemory(delta, visible.id)
        reserved = true
      }
      if (visible.canvas.width !== width) visible.canvas.width = width
      if (visible.canvas.height !== height) visible.canvas.height = height
      visible.context.transferFromImageBitmap(bitmap)
    } catch (error) {
      if (reserved) this.#releaseMemory(delta)
      bitmap.close()
      throw error
    }
    if (delta < 0) this.#releaseMemory(-delta)
    this.#visibleBytes += delta
    visible.visibleBytes = nextBytes
    visible.width = width
    visible.height = height
    visible.retained = true
    visible.painter = undefined
  }

  #releaseVisibleBytes(visible: VisibleSurface): void {
    if (visible.visibleBytes === 0) return
    this.#visibleBytes -= visible.visibleBytes
    this.#releaseMemory(visible.visibleBytes)
    visible.visibleBytes = 0
  }

  #reserveMemory(bytes: number, protectedSurfaceId?: number): void {
    if (bytes <= 0) return
    if (this.#memoryUsed + bytes > this.#memoryLimit) {
      const deficit = this.#memoryUsed + bytes - this.#memoryLimit
      this.#presenter.reclaim(deficit, protectedSurfaceId)
    }
    if (this.#memoryUsed + bytes > this.#memoryLimit)
      throw new RangeError("Display pixel memory limit")
    this.#memoryUsed += bytes
  }

  #releaseMemory(bytes: number): void {
    if (bytes <= 0) return
    this.#memoryUsed = Math.max(0, this.#memoryUsed - bytes)
  }

  #deleteEntry(id: number, entry: SurfaceEntry): void {
    this.#entries.delete(id)
    if (entry.imageId === undefined) return
    const remaining = (this.#imageCounts.get(entry.imageId) ?? 1) - 1
    if (remaining <= 0) this.#imageCounts.delete(entry.imageId)
    else this.#imageCounts.set(entry.imageId, remaining)
  }

  #discardStagedItem(item: StagedSurfaceFrame): void {
    item.bitmap.close()
    this.#stagedBytes -= item.bytes
    this.#releaseMemory(item.bytes)
  }

  #discardStagedList(list: readonly StagedSurfaceFrame[]): void {
    for (const item of list) this.#discardStagedItem(item)
  }

  #invalidateUnselected(
    list: readonly StagedSurfaceFrame[],
    selectedIds: ReadonlySet<number>,
  ): void {
    for (const item of list) {
      if (selectedIds.has(item.id)) continue
      this.#presenter.invalidateSurface(item.id)
    }
  }

  #cancelGroupRevisionsForSurface(
    group: number,
    revisions: Map<number, StagedSurfaceFrame[]>,
    surfaceId: number,
    canceled: CanceledRevision[],
  ): void {
    for (const [revision, list] of Array.from(revisions)) {
      if (!list.some((item) => item.id === surfaceId)) continue
      revisions.delete(revision)
      for (const item of list) this.#presenter.invalidateSurface(item.id)
      this.#discardStagedList(list)
      canceled.push({ group, revision })
    }
  }
}

function validateGroupRevision(group: number, revision: number): void {
  if (!Number.isSafeInteger(group) || group < 1) throw new RangeError("Invalid revision group")
  if (!Number.isSafeInteger(revision) || revision < 1) throw new RangeError("Invalid revision")
}

function rebindFailure(message: string): SurfaceRebindResult {
  return { ok: false, republished: false, retainedLost: false, message }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function resizeCanvas(canvas: OffscreenCanvas, width: number, height: number): string | undefined {
  try {
    canvas.width = width
    canvas.height = height
    return undefined
  } catch (error) {
    return errorMessage(error)
  }
}

function clearContextQuietly(context: ImageBitmapRenderingContext): void {
  try {
    context.transferFromImageBitmap(null)
  } catch {
    // Closing foreign windows may already have detached their placeholder.
  }
}

function transferBitmapQuietly(context: ImageBitmapRenderingContext, bitmap: ImageBitmap): boolean {
  try {
    context.transferFromImageBitmap(bitmap)
    return true
  } catch {
    return false
  }
}

function closeBitmapQuietly(bitmap: ImageBitmap): void {
  try {
    bitmap.close()
  } catch {
    // Ignore close errors on already-detached bitmaps.
  }
}

function extractVisibleBitmap(canvas: OffscreenCanvas): {
  readonly bitmap: ImageBitmap | undefined
  readonly emptied: boolean
} {
  if (typeof canvas.transferToImageBitmap !== "function") {
    return { bitmap: undefined, emptied: false }
  }
  try {
    const extracted = canvas.transferToImageBitmap()
    if (extracted && extracted.width > 0 && extracted.height > 0) {
      return { bitmap: extracted, emptied: true }
    }
    if (extracted) closeBitmapQuietly(extracted)
    return { bitmap: undefined, emptied: true }
  } catch {
    return { bitmap: undefined, emptied: false }
  }
}
