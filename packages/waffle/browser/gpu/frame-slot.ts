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
  /** A newer frame was staged, even if that one is gone by now. */
  overtaken: boolean
  answer?: (published: boolean) => void
}

/** Mailbox holds the oldest frame the compositor has yet to commit or show, and the newest. */
const MAILBOX_FRAMES = 2

/** How many frames may owe their credit. A surface at the limit refuses the next one. */
export const FRAME_LIMIT = { [PresentMode.fifo]: 1, [PresentMode.mailbox]: 64 } as const

/**
 * A page tick publishes a ready bitmap once its binding authorizes the frame.
 *
 * Every frame owes one credit from the moment it is staged. The limit counts exactly those frames,
 * so each credit makes room for one more, and a refused guest always has a credit to wait for.
 *
 * A FIFO surface holds one frame, and returns its credit once the frame is shown or dropped. A
 * mailbox surface replaces instead: a third frame replaces the newest, and the oldest gives way
 * once a newer one is ready and committed. Dropping the oldest any sooner would let a fast guest
 * replace every frame before its commit arrives, and show none. A mailbox credit also waits for
 * the frame's commit and validation, so no accepted ticket is forgotten before its commit.
 */
export class FrameSlot implements DisplayFrameListener {
  /** The frames that still have their image, oldest first. */
  #pending: Submission[] = []
  /** The frames that still owe their credit, with or without an image. */
  #owed = new Set<Frame>()

  constructor(
    private readonly mode: PresentMode,
    private readonly live: () => boolean,
    private readonly credit: () => void,
    private readonly failed: (message: string) => void,
  ) {}

  get available(): boolean {
    return this.#owed.size < FRAME_LIMIT[this.mode]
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
    for (const older of this.#pending) older.overtaken = true
    this.#pending.push({ frame, bitmap, ready: direct, overtaken: false })
    this.#owed.add(frame)
    this.#advance()
    const slot = new WeakRef(this)
    const owed = this.#owed
    const validated = (error?: string) => {
      const owner = slot.deref()
      // Dropping the frames starts a new set, and nothing more is reported about the old ones.
      if (owner && owner.#owed === owed) owner.#validated(frame, error)
    }
    void validation.then(
      (errors) => validated(errors.find(Boolean)?.message),
      (error: unknown) => validated(String(error)),
    )
  }

  #validated(frame: Frame, error: string | undefined): void {
    frame.settled = true
    const pending = this.#pending.find((submission) => submission.frame === frame)
    if (!pending) {
      if (error !== undefined && frame.shown && this.live()) this.failed(error)
      this.#returnCredit(frame)
      return
    }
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
    if (!pending) return reply(this.#commitReplaced(ticket))
    if (pending.frame.committed) return reply(false)
    pending.frame.committed = true
    pending.answer = reply
    this.#advance()
  }

  /** The compositor releases the buffer and answers the frame callbacks of a replaced frame too. */
  #commitReplaced(ticket: number): boolean {
    for (const frame of this.#owed) {
      if (frame.ticket !== ticket || frame.committed) continue
      frame.committed = true
      this.#returnCredit(frame)
      return true
    }
    return false
  }

  abandon(ticket: number): boolean {
    if (ticket === NO_PRESENT_TICKET) return false
    const pending = this.#pending.find(({ frame }) => frame.ticket === ticket)
    if (!pending) return this.#commitReplaced(ticket)
    this.#cancel(pending)
    return true
  }

  cancel(): void {
    for (let owed = this.drop(); owed > 0; owed--) this.credit()
  }

  /** Returns how many credits the dropped frames still owed. */
  drop(): number {
    const pending = this.#pending
    const owed = this.#owed.size
    this.#pending = []
    this.#owed = new Set()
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
    this.#returnCredit(pending.frame)
  }

  /**
   * Leaves the newest publishable frame as the oldest, so a tick only looks there.
   *
   * A compositor may hold a commit back until the one before is answered, and a hidden page has no
   * tick to publish a frame. So a publishable frame waits for its tick only while it is the newest
   * ever staged. Any other is answered at once, since later tickets may need their commits before
   * the guest can stage again, even if no later image is left.
   */
  #advance(): void {
    const newest = this.#pending.findLastIndex(isPublishable)
    if (newest < 0) return
    for (const older of this.#pending.splice(0, newest)) this.#replace(older)
    const oldest = this.#pending[0]!
    if (oldest.overtaken) answer(oldest, true)
  }

  #replace(submission: Submission): void {
    discard(submission, true)
    this.#returnCredit(submission.frame)
  }

  #cancel(submission: Submission): void {
    this.#pending.splice(this.#pending.indexOf(submission), 1)
    discard(submission, false)
    submission.frame.committed = true
    this.#returnCredit(submission.frame)
  }

  /** Called for a frame without an image, whenever one of the things it waits for came in. */
  #returnCredit(frame: Frame): void {
    const finished = frame.committed && frame.settled
    if (this.mode === PresentMode.mailbox && !finished) return
    if (this.#owed.delete(frame)) this.credit()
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
