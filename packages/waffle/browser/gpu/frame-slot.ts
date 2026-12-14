import type { DisplayFrameListener, StagedGpuBitmap } from "../display/service-protocol.js"
import { NO_PRESENT_TICKET } from "./protocol.js"

interface Submission {
  readonly identity: object
  readonly bitmap: StagedGpuBitmap
  readonly ticket: number
  ready: boolean
  settled: boolean
  committed?: (published: boolean) => void
}

/** A page tick publishes a ready bitmap once its binding authorizes the frame. */
export class FrameSlot implements DisplayFrameListener {
  #pending?: Submission
  readonly #published = new Set<object>()

  constructor(
    private readonly live: () => boolean,
    private readonly credit: () => void,
    private readonly failed: (message: string) => void,
  ) {}

  get available(): boolean {
    return !this.#pending
  }

  stage(
    ticket: number,
    bitmap: StagedGpuBitmap,
    validation: Promise<readonly (GPUError | null)[]>,
  ): void {
    const identity = {}
    // A direct frame already has page authorization. Native scopes can settle behind
    // unrelated queue submissions, so keep reporting their errors asynchronously.
    this.#pending = {
      ticket,
      bitmap,
      identity,
      ready: ticket === NO_PRESENT_TICKET,
      settled: false,
    }
    const slot = new WeakRef(this)
    const validated = (error?: string) => {
      const owner = slot.deref()
      if (owner) owner.#validated(identity, error)
    }
    void validation.then(
      (errors) => validated(errors.find(Boolean)?.message),
      (error: unknown) => validated(String(error)),
    )
  }

  #validated(identity: object, error: string | undefined): void {
    const pending = this.#pending
    if (this.#published.delete(identity)) {
      if (error !== undefined && this.live()) this.failed(error)
      return
    }
    if (!pending || pending.identity !== identity) return
    pending.settled = true
    if (error === undefined) {
      pending.ready = true
      return
    }
    this.failed(error)
    this.cancel()
  }

  commit(ticket: number, reply: (published: boolean) => void): void {
    const pending = this.#pending
    if (!pending || pending.ticket !== ticket || pending.committed || ticket === NO_PRESENT_TICKET)
      return reply(false)
    pending.committed = reply
  }

  abandon(ticket: number): boolean {
    if (ticket === NO_PRESENT_TICKET || this.#pending?.ticket !== ticket) return false
    this.cancel()
    return true
  }

  cancel(): void {
    if (this.drop()) this.credit()
  }

  drop(): boolean {
    this.#published.clear()
    const pending = this.#pending
    if (!pending) return false
    this.#pending = undefined
    pending.bitmap.discard()
    pending.committed?.(false)
    return true
  }

  onFrameTick(): void {
    const pending = this.#pending
    if (!pending?.ready || (!pending.committed && pending.ticket !== NO_PRESENT_TICKET)) return
    if (!this.live()) {
      this.drop()
      return
    }
    this.#pending = undefined
    try {
      pending.bitmap.publish()
      if (!pending.settled) this.#published.add(pending.identity)
      pending.committed?.(true)
    } catch (error) {
      this.failed(String(error))
      pending.committed?.(false)
    }
    this.credit()
  }
}
