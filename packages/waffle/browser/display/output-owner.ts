import { DisplayShmError, DISPLAY_PIXEL_MEMORY_LIMIT } from "./protocol.js"
import {
  OutputResult,
  checkSpans,
  OutputOp,
  type ShmOutput,
  type ShmImage,
  type ShmTarget,
  type ShmPlacement,
  type ShmChange,
  type ShmBatch,
  type OutputCommand,
  type OutputRequest,
  type OutputReceipt,
} from "./shm-output.js"

interface OutputPort {
  serviceDrained(): Promise<void>
  claim(imageId: number): number
  release(imageId: number): void
  post(request: OutputRequest, transfer: Transferable[]): void
}
interface Pending {
  readonly ticket: number
  readonly op: OutputCommand["op"]
  readonly resolve: () => void
  readonly reject: (error: Error) => void
  readonly target?: ShmTarget
  readonly document?: Document
  upload?: () => void
  cancel?: () => void
  decided?: boolean
  error?: Error
}

function remove(canvas: HTMLCanvasElement | undefined) {
  if (!canvas) return
  canvas.remove()
  canvas.width = 0
}

function discard(receipt: OutputReceipt) {
  if (receipt.result.status === OutputResult.ready) receipt.result.image.close()
}

function isDataCloneError(error: unknown): error is DOMException {
  return error instanceof DOMException && error.name === "DataCloneError"
}

/** Part of the page's revision owner. A root has at most one selected transaction. */
export class OutputRevisions {
  readonly #outputs = new Map<number, OutputOwner>()
  async open(port: OutputPort, imageId: number, width: number, height: number): Promise<ShmOutput> {
    const root = port.claim(imageId)
    const owner = new OutputOwner(port, imageId, root, width, height, () =>
      this.#outputs.delete(root),
    )
    this.#outputs.set(root, owner)
    try {
      await owner.request({ op: OutputOp.open, width, height, imageId })
      return owner.handle
    } catch (error) {
      await owner.dispose()
      throw error
    }
  }
  receive(receipt: OutputReceipt) {
    const owner = this.#outputs.get(receipt.root)
    if (!owner) return discard(receipt)
    owner.receive(receipt)
  }
  failAll() {
    for (const owner of this.#outputs.values()) void owner.dispose(false)
  }
}

class OutputOwner {
  readonly handle: ShmOutput
  readonly #port: OutputPort
  readonly #imageId: number
  readonly #root: number
  readonly #width: number
  readonly #height: number
  readonly #forget: () => void
  readonly #images = new Set<ShmImage>()
  readonly #batches = new Map<ShmBatch, number>()
  #sink: HTMLCanvasElement | undefined
  #pending: Pending | undefined
  #ticket = 0
  #closed = false
  #released = false
  readonly #retirement = new AbortController()
  readonly #drain = Promise.withResolvers<void>()
  #closingTicket?: number
  constructor(
    port: OutputPort,
    imageId: number,
    id: number,
    width: number,
    height: number,
    forget: () => void,
  ) {
    this.#port = port
    this.#imageId = imageId
    this.#root = id
    this.#width = width
    this.#height = height
    this.#forget = forget
    const root = Object.freeze({ id })
    this.#images.add(root)
    // Retirement can precede the first caller joining a failed drain.
    void this.#drain.promise.catch(() => {})
    const api: ShmOutput = {
      retired: this.#retirement.signal,
      root,
      createImage: () => this.#createImage(),
      retire: (image) => this.#retire(image),
      retain: (batch) => this.#retain(batch),
      stage: (changes) => this.#stage(changes),
      present: (target, layers, batch) => this.#present(target, layers, batch),
      attach: (target) => this.request({ op: OutputOp.attach }, target),
      dispose: () => this.dispose(),
    }
    this.handle = Object.freeze(api)
  }
  #available() {
    if (this.#closed || this.#pending) throw new Error("Output unavailable or awaiting settlement")
  }
  #id(image: ShmImage) {
    if (!this.#images.has(image)) throw new Error("Unknown output image")
    return image.id
  }
  async #createImage() {
    this.#available()
    const id = this.#port.claim(this.#imageId)
    const image = Object.freeze({ id })
    this.#images.add(image)
    try {
      await this.request({ op: OutputOp.add, id })
      if (this.#closed) throw new Error("Output retired")
      return image
    } catch (error) {
      if (!this.#closed && this.#images.delete(image)) this.#port.release(this.#imageId)
      throw error
    }
  }
  async #retire(image: ShmImage) {
    await this.request({ op: OutputOp.retire, id: this.#id(image) })
    if (this.#images.delete(image)) this.#port.release(this.#imageId)
  }
  async #stage(changes: readonly ShmChange[]): Promise<ShmBatch> {
    this.#available()
    for (const change of changes) {
      checkSpans(change.frame)
      const { pixels } = change.frame
      if (!(pixels instanceof ArrayBuffer) || pixels.byteLength === 0)
        throw new RangeError("Expected non-empty ArrayBuffer pixels")
    }
    const updates = changes.map(({ image, frame, sequence }) => ({
      id: this.#id(image),
      sequence,
      frame,
    }))
    const transfer = Array.from(new Set(updates.map((u) => u.frame.pixels)))
    if (transfer.reduce((n, b) => n + b.byteLength, 0) > DISPLAY_PIXEL_MEMORY_LIMIT)
      throw new RangeError("Excessive input")
    const bytes = updates.reduce((sum, u) => sum + u.frame.pixels.byteLength, 0)
    const sent = this.request({ op: OutputOp.reserve, bytes }, undefined, (ticket) => {
      const command = { op: OutputOp.stage, updates } as const
      this.#port.post({ root: this.#root, ticket, command }, transfer)
    })
    const ticket = this.#ticket
    await sent
    if (this.#closed) throw new Error("Output retired")
    const batch = Object.freeze({
      discard: async () => {
        this.#available()
        if (this.#batches.delete(batch)) await this.request({ op: OutputOp.discard, batch: ticket })
      },
    })
    this.#batches.set(batch, ticket)
    return batch
  }
  async #retain(batch: ShmBatch) {
    this.#available()
    const id = this.#batches.get(batch)
    if (!id) throw new Error("Unknown batch")
    this.#batches.delete(batch)
    await this.request({ op: OutputOp.retain, batch: id })
  }
  async #present(target: ShmTarget, placements: readonly ShmPlacement[], batch?: ShmBatch) {
    const layers = placements.map(({ image, x, y }) => ({ id: this.#id(image), x, y }))
    this.#available()
    const selected = batch && this.#batches.get(batch)
    if (batch && !selected) throw new Error("Unknown staged output")
    if (batch) this.#batches.delete(batch)
    return this.request({ op: OutputOp.present, layers, batch: selected }, target)
  }
  async request(command: OutputCommand, target?: ShmTarget, upload?: (ticket: number) => void) {
    this.#available()
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    const ticket = ++this.#ticket
    this.#pending = {
      ticket,
      op: command.op,
      target,
      resolve,
      reject,
      document: target?.host.ownerDocument,
      upload: upload ? () => upload(ticket) : undefined,
    }
    try {
      this.#port.post({ root: this.#root, ticket, command }, [])
    } catch (error) {
      this.#pending = undefined
      reject(error instanceof Error ? error : new Error(String(error)))
      if (!isDataCloneError(error)) void this.dispose(false)
    }
    return promise
  }
  #upload(pending: Pending) {
    const send = pending.upload
    pending.upload = undefined
    try {
      send?.()
    } catch (error) {
      if (isDataCloneError(error)) pending.reject(error)
      void this.dispose()
    }
  }
  receive(receipt: OutputReceipt) {
    const pending = this.#pending
    if (receipt.ticket === this.#closingTicket) {
      discard(receipt)
      if (
        receipt.result.status === OutputResult.done ||
        receipt.result.status === OutputResult.failed
      )
        this.#release()
      return
    }
    if (!pending || pending.ticket !== receipt.ticket) return discard(receipt)
    const { result } = receipt
    if (result.status === OutputResult.reserved) return this.#upload(pending)
    if (result.status === OutputResult.ready) {
      if (!pending.target || pending.cancel || pending.decided !== undefined)
        return discard(receipt)
      if (this.#closed) {
        discard(receipt)
        return this.#decide(pending, new Error("Retired destination"))
      }
      try {
        this.#schedule(pending, pending.target, result.image)
      } catch (error) {
        result.image.close()
        this.#decide(pending, error instanceof Error ? error : new Error(String(error)))
      }
      return
    }
    if (
      result.status === OutputResult.done &&
      (pending.upload || (pending.target && pending.decided === undefined))
    )
      return
    this.#pending = undefined
    pending.cancel?.()
    if (this.#closed) return this.#close()
    if (result.status === OutputResult.failed) {
      pending.reject(new DisplayShmError(result.code, result.message))
      if (pending.decided) void this.dispose()
      return
    }
    if (pending.error) pending.reject(pending.error)
    else pending.resolve()
  }
  #isStationaryRepaint(pending: Pending, host: HTMLElement, doc: Document): boolean {
    return (
      pending.op === OutputOp.present &&
      this.#sink !== undefined &&
      this.#sink.parentElement === host &&
      this.#sink.ownerDocument === doc
    )
  }
  #schedule(pending: Pending, target: ShmTarget, image: ImageBitmap) {
    const { host, signal } = target
    const doc = host.ownerDocument
    const view = doc.defaultView
    if (
      !view ||
      doc !== pending.document ||
      signal.aborted ||
      !host.isConnected ||
      image.width !== this.#width ||
      image.height !== this.#height
    ) {
      image.close()
      this.#decide(pending, new Error("Invalid output destination"))
      return
    }
    if (this.#isStationaryRepaint(pending, host, doc)) {
      this.#install(pending, target, image, doc)
      return
    }
    const abort = () => {
      if (this.#closed) return
      pending.cancel?.()
      this.#decide(pending, new Error("Output cancelled"))
    }
    const frame = view.requestAnimationFrame(() => {
      signal.removeEventListener("abort", abort)
      pending.cancel = undefined
      this.#install(pending, target, image, doc)
    })
    pending.cancel = () => {
      signal.removeEventListener("abort", abort)
      view.cancelAnimationFrame(frame)
      image.close()
      pending.cancel = undefined
    }
    signal.addEventListener("abort", abort, { once: true })
  }
  #install(pending: Pending, target: ShmTarget, image: ImageBitmap, doc: Document) {
    const { host } = target
    const old = this.#sink
    let sink: HTMLCanvasElement | undefined
    try {
      if (
        !target.current() ||
        this.#closed ||
        this.#pending !== pending ||
        target.signal.aborted ||
        host.ownerDocument !== doc ||
        !host.isConnected ||
        doc.defaultView?.document !== doc
      )
        throw new Error("Stale output destination")
      if (old?.parentElement === host) sink = old
      else {
        sink = doc.createElement("canvas")
        sink.width = this.#width
        sink.height = this.#height
      }
      const ctx = sink.getContext("bitmaprenderer")
      if (!ctx) throw new Error("Bitmap renderer unavailable")
      ctx.transferFromImageBitmap(image)
      if (sink !== old) host.append(sink)
      if (this.#closed) throw new Error("Output retired")
    } catch (error) {
      image.close()
      if (sink !== old) remove(sink)
      this.#decide(pending, error instanceof Error ? error : new Error(String(error)))
      return
    }
    this.#sink = sink
    if (old !== sink) remove(old)
    this.#decide(pending)
    if (this.#closed) return
    try {
      target.installed(sink)
    } catch {
      void this.dispose()
    }
  }
  #decide(pending: Pending, error?: Error) {
    if (this.#pending !== pending || pending.decided !== undefined || this.#released) return
    pending.error = error
    pending.decided = !error
    try {
      this.#port.post(
        {
          root: this.#root,
          ticket: pending.ticket,
          command: { op: OutputOp.decide, installed: !error },
        },
        [],
      )
    } catch {
      void this.dispose(false)
    }
  }
  #teardown(send: boolean) {
    this.#closed = true
    const pending = this.#pending
    const hadCancel = pending?.cancel !== undefined
    remove(this.#sink)
    this.#sink = undefined
    pending?.cancel?.()
    pending?.reject(new Error("Output retired"))
    this.#retirement.abort()
    if (!send || this.#released) return
    if (hadCancel && pending) this.#decide(pending, new Error("Output retired"))
    if (!pending?.target) this.#close()
  }
  dispose(send = true): Promise<void> {
    if (!this.#closed) this.#teardown(send)
    if (!send) this.#release(true)
    return this.#drain.promise
  }
  #close() {
    if (this.#released) return
    this.#pending = undefined
    this.#closingTicket = ++this.#ticket
    try {
      this.#port.post(
        { root: this.#root, ticket: this.#closingTicket, command: { op: OutputOp.close } },
        [],
      )
    } catch {
      this.#release(true)
    }
  }
  #release(lost = false) {
    if (this.#released) return
    this.#released = true
    this.#pending = undefined
    this.#forget()
    this.#batches.clear()
    for (let i = 0; i < this.#images.size; i++) this.#port.release(this.#imageId)
    this.#images.clear()
    this.#drain.resolve(lost ? this.#port.serviceDrained() : undefined)
  }
}
