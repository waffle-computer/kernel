import { DisplayShmError, DisplayShmErrorCode } from "./protocol.js"
import {
  OutputOp,
  OutputResult,
  type OutputRequest,
  type Patch,
  type OutputResponse,
  type OutputCommand,
  type OutputReceipt,
} from "./shm-output.js"
import { validateDimensions, type PixelMemoryAccount } from "./shm-presenter.js"
import type { softwareRaster } from "./shm-content.js"
import { ShmScene } from "./shm-scene.js"

interface Entry {
  readonly scene: ShmScene
  latest: number
  credit?: number
  selected?: number
  rendering: boolean
  closed: boolean
}

type Send = (reply: OutputReceipt, transfer?: Transferable[]) => void
interface OutputResources {
  readonly account: PixelMemoryAccount
  readonly raster?: typeof softwareRaster
  register(id: number, imageId: number): void
  remove(id: number): void
  wake(): void
}

function failure(error: unknown): OutputResponse {
  let code: DisplayShmErrorCode = DisplayShmErrorCode.internal
  if (error instanceof DisplayShmError) code = error.code
  if (error instanceof RangeError) code = DisplayShmErrorCode.invalidFrame
  if (error instanceof RangeError && error.message === "Display pixel memory limit")
    code = DisplayShmErrorCode.pixelMemoryLimit
  return {
    status: OutputResult.failed,
    code,
    message: error instanceof Error ? error.message : String(error),
  }
}

const done = { status: OutputResult.done } as const

/** The display service holds a scene until the proposal's bitmap has drained or been returned. */
export class OutputService {
  readonly #entries = new Map<number, Entry>()
  constructor(readonly resources: OutputResources) {}
  get active() {
    return this.#entries.size > 0
  }

  receive(request: OutputRequest, send: Send) {
    const respond = (result: OutputResponse, transfer?: Transferable[]) =>
      send({ root: request.root, ticket: request.ticket, result }, transfer)
    try {
      this.#dispatch(request, respond)
    } catch (error) {
      respond(failure(error))
    }
  }

  #dispatch(
    request: OutputRequest,
    respond: (result: OutputResponse, transfer?: Transferable[]) => void,
  ) {
    const { root, ticket, command } = request
    if (!Number.isSafeInteger(ticket) || ticket < 1) return
    const entry = this.#entries.get(root)
    if (command.op === OutputOp.open) {
      if (entry) return
      this.#open(root, ticket, command)
      return respond(done)
    }
    if (!entry) throw new Error("Unknown output")
    if (entry.closed) return
    if (command.op === OutputOp.decide) {
      if (entry.rendering || entry.selected !== ticket) return
      entry.selected = undefined
      entry.scene.settle(command.installed)
      return respond(done)
    }
    if (command.op === OutputOp.stage) {
      if (ticket !== entry.latest || entry.credit === undefined) return
      this.#upload(entry, ticket, command.updates)
      return respond(done)
    }
    if (ticket <= entry.latest) return
    if (command.op === OutputOp.close) {
      if (entry.selected !== undefined) return
      this.#close(entry)
      return respond(done)
    }
    if (entry.credit !== undefined || entry.selected !== undefined)
      throw new Error("Pending publication")
    entry.latest = ticket
    if (command.op === OutputOp.reserve) {
      if (!Number.isSafeInteger(command.bytes) || command.bytes <= 0)
        throw new RangeError("Invalid allocation")
      this.resources.account.reserve(command.bytes)
      entry.credit = command.bytes
      return respond({ status: OutputResult.reserved })
    }
    if (command.op === OutputOp.present || command.op === OutputOp.attach) {
      void this.#render(entry, request, respond)
      return
    }
    this.#edit(entry.scene, command)
    respond(done)
  }

  #upload(entry: Entry, ticket: number, updates: readonly Patch[]) {
    const credit = entry.credit!
    entry.credit = undefined
    try {
      entry.scene.content.stage(ticket, updates, credit)
    } catch (error) {
      this.resources.account.release(credit)
      throw error
    }
  }
  #open(
    root: number,
    ticket: number,
    command: Extract<OutputCommand, { op: typeof OutputOp.open }>,
  ) {
    const { width, height, imageId } = command
    validateDimensions(width, height)
    this.resources.register(root, imageId)
    try {
      const scene = new ShmScene(
        root,
        imageId,
        width,
        height,
        this.resources.account,
        this.resources.raster,
      )
      scene.content.images.set(root, undefined)
      this.#entries.set(root, { scene, latest: ticket, rendering: false, closed: false })
    } catch (error) {
      this.resources.remove(root)
      throw error
    }
  }

  #edit(
    scene: ShmScene,
    command: Extract<
      OutputCommand,
      {
        op:
          | typeof OutputOp.add
          | typeof OutputOp.retire
          | typeof OutputOp.retain
          | typeof OutputOp.discard
      }
    >,
  ) {
    const { content } = scene
    switch (command.op) {
      case OutputOp.add:
        this.resources.register(command.id, scene.imageId)
        content.images.set(command.id, undefined)
        return
      case OutputOp.retire:
        if (
          command.id === scene.root ||
          !content.images.has(command.id) ||
          content.pending(command.id) ||
          scene.layout.some((l) => l.id === command.id)
        )
          throw new Error("Image is unavailable or still in use")
        content.retire(command.id)
        this.resources.remove(command.id)
        return
      case OutputOp.retain:
        return scene.retain(command.batch)
      case OutputOp.discard:
        return content.discard(command.batch)
      default:
        throw new Error("Unknown output operation")
    }
  }

  async #render(
    entry: Entry,
    { ticket, command }: OutputRequest,
    respond: (r: OutputResponse, transfer?: Transferable[]) => void,
  ) {
    const { scene } = entry
    const batch = command.op === OutputOp.present ? command.batch : undefined
    entry.selected = ticket
    entry.rendering = true
    let image: ImageBitmap | undefined
    try {
      image = await scene.prepare(
        command.op === OutputOp.present ? command.layers : undefined,
        batch,
      )
      if (entry.closed) {
        image.close()
        return
      }
      entry.rendering = false
      respond({ status: OutputResult.ready, image }, [image])
    } catch (error) {
      image?.close()
      entry.selected = undefined
      scene.settle(false)
      if (batch !== undefined && scene.content.batches.has(batch)) scene.content.discard(batch)
      if (!entry.closed) respond(failure(error))
    } finally {
      entry.rendering = false
      if (entry.closed) this.#release(entry)
    }
  }
  #release(entry: Entry) {
    const { scene } = entry
    this.#entries.delete(scene.root)
    if (entry.credit !== undefined) this.resources.account.release(entry.credit)
    for (const id of scene.content.images.keys()) this.resources.remove(id)
    scene.dispose()
    this.resources.wake()
  }
  #close(entry: Entry) {
    entry.closed = true
    if (!entry.rendering) this.#release(entry)
  }
  dispose() {
    for (const entry of this.#entries.values()) this.#close(entry)
  }
}
