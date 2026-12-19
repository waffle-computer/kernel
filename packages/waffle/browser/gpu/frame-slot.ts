import type { DisplayFrameListener, StagedGpuBitmap } from "../display/service-protocol.js"
import { NO_PRESENT_TICKET, PresentMode } from "./protocol.js"

/** What stays to be learned about a frame, also once its image is gone. */
interface Frame {
  readonly ticket: number
  committed: boolean
  settled: boolean
  shown: boolean
}

interface Submission {
  readonly frame: Frame
  readonly bitmap: StagedGpuBitmap
  ready: boolean
  answer?: (published: boolean) => void
}

/** Mailbox holds the oldest frame the compositor has yet to commit or show, and the newest. */
const MAILBOX_FRAMES = 2

/**
 * Mailbox frames without an image that still wait for their commit or their validation. At the
 * limit a surface refuses frames, as FIFO does, so that no accepted ticket is ever forgotten.
 */
export const UNFINISHED_FRAME_LIMIT = 64

/**
 * A page tick publishes a ready bitmap once its binding authorizes the frame.
 *
 * A FIFO surface holds one frame, and returns its credit once the frame is shown or dropped. A
 * mailbox surface takes frames all the time: a third one replaces the newest, and the oldest gives
 * way once a newer one is ready and committed. Dropping the oldest any sooner would let a fast
 * guest replace every frame before its commit arrives, and show none.
 *
 * A mailbox frame returns its credit once its commit and its validation are through as well. A
 * guest refused at the limit therefore always has a credit to wait for.
 */
export class FrameSlot implements DisplayFrameListener {
  /** Oldest first. */
  #pending: Submission[] = []
  /** Frames that gave up their image with a commit or a validation still to come. */
  readonly #unfinished = new Set<Frame>()

  constructor(
    private readonly mode: PresentMode,
    private readonly live: () => boolean,
    private readonly credit: () => void,
    private readonly failed: (message: string) => void,
  ) {}

  get available(): boolean {
    if (this.mode === PresentMode.fifo) return this.#pending.length === 0
    return this.#unfinished.size < UNFINISHED_FRAME_LIMIT
  }

  /** Called before the next frame is staged, so a surface never holds more than its share. */
  makeRoom(): void {
    if (this.#pending.length === MAILBOX_FRAMES) this.#replace(this.#pending.pop()!)
  }

  stage(
    ticket: number,
    bitmap: StagedGpuBitmap,
    validation: Promise<readonly (GPUError | null)[]>,
  ): void {
    // A direct frame already has page authorization. Native scopes can settle behind
    // unrelated queue submissions, so keep reporting their errors asynchronously.
    const direct = ticket === NO_PRESENT_TICKET
    const frame: Frame = { ticket, committed: direct, settled: false, shown: false }
    this.#pending.push({ frame, bitmap, ready: direct })
    this.#advance()
    const slot = new WeakRef(this)
    const validated = (error?: string) => {
      const owner = slot.deref()
      if (owner) owner.#validated(frame, error)
    }
    void validation.then(
      (errors) => validated(errors.find(Boolean)?.message),
      (error: unknown) => validated(String(error)),
    )
  }

  #validated(frame: Frame, error: string | undefined): void {
    frame.settled = true
    if (this.#unfinished.has(frame)) {
      if (error !== undefined && frame.shown && this.live()) this.failed(error)
      this.#finish(frame)
      return
    }
    const pending = this.#pending.find((submission) => submission.frame === frame)
    if (!pending) return
    if (error === undefined) {
      pending.ready = true
      this.#advance()
      return
    }
    this.failed(error)
    this.#cancel(pending)
  }

  commit(ticket: number, reply: (published: boolean) => void): void {
    if (ticket === NO_PRESENT_TICKET) return reply(false)
    const pending = this.#pending.find(({ frame }) => frame.ticket === ticket)
    if (!pending) return reply(this.#commitUnfinished(ticket))
    if (pending.frame.committed) return reply(false)
    pending.frame.committed = true
    pending.answer = reply
    this.#advance()
  }

  /** The compositor releases the buffer and answers the frame callbacks of a replaced frame too. */
  #commitUnfinished(ticket: number): boolean {
    for (const frame of this.#unfinished) {
      if (frame.ticket !== ticket || frame.committed) continue
      frame.committed = true
      this.#finish(frame)
      return true
    }
    return false
  }

  abandon(ticket: number): boolean {
    if (ticket === NO_PRESENT_TICKET) return false
    const pending = this.#pending.find(({ frame }) => frame.ticket === ticket)
    if (!pending) return this.#commitUnfinished(ticket)
    this.#cancel(pending)
    return true
  }

  cancel(): void {
    for (let owed = this.drop(); owed > 0; owed--) this.credit()
  }

  /** Returns how many credits the dropped frames still owed. */
  drop(): number {
    const pending = this.#pending
    const owed = pending.length + (this.mode === PresentMode.mailbox ? this.#unfinished.size : 0)
    this.#pending = []
    this.#unfinished.clear()
    for (const submission of pending) discard(submission, false)
    return owed
  }

  onFrameTick(): void {
    const pending = this.#pending[0]
    if (!pending || !isPublishable(pending)) return
    if (!this.live()) {
      this.drop()
      return
    }
    this.#pending.shift()
    try {
      pending.bitmap.publish()
      pending.frame.shown = true
      answer(pending, true)
    } catch (error) {
      this.failed(String(error))
      answer(pending, false)
    }
    this.#retire(pending.frame)
  }

  /**
   * Leaves the newest publishable frame as the oldest, so a tick only looks there.
   *
   * A compositor may hold a commit back until the one before is answered, and a hidden page has no
   * tick to publish a frame. So a publishable frame is answered as soon as a newer one waits behind
   * it: from then on it is shown or gives way, and the newer one needs its commit for either.
   */
  #advance(): void {
    const newest = this.#pending.findLastIndex(isPublishable)
    if (newest < 0) return
    for (const older of this.#pending.splice(0, newest)) this.#replace(older)
    if (this.#pending.length > 1) answer(this.#pending[0]!, true)
  }

  #replace(submission: Submission): void {
    discard(submission, true)
    this.#retire(submission.frame)
  }

  #cancel(submission: Submission): void {
    this.#pending.splice(this.#pending.indexOf(submission), 1)
    discard(submission, false)
    submission.frame.committed = true
    this.#retire(submission.frame)
  }

  #retire(frame: Frame): void {
    this.#unfinished.add(frame)
    if (this.mode === PresentMode.fifo) this.credit()
    this.#finish(frame)
  }

  #finish(frame: Frame): void {
    if (!frame.committed || !frame.settled) return
    this.#unfinished.delete(frame)
    if (this.mode === PresentMode.mailbox) this.credit()
  }
}

function isPublishable({ frame, ready }: Submission): boolean {
  return ready && frame.committed
}

function answer(submission: Submission, published: boolean): void {
  submission.answer?.(published)
  submission.answer = undefined
}

function discard(submission: Submission, published: boolean): void {
  submission.bitmap.discard()
  answer(submission, published)
}
