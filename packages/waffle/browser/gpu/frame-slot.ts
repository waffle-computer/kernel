import type { DisplayFrameListener, StagedGpuBitmap } from "../display/service-protocol.js"
import { NO_PRESENT_TICKET, PresentMode } from "./protocol.js"

interface Submission {
  readonly identity: object
  readonly bitmap: StagedGpuBitmap
  readonly ticket: number
  ready: boolean
  settled: boolean
  committed: boolean
  /** Frames behind this one were replaced, so a compositor has more commits to make. */
  overtaken: boolean
  answer?: (published: boolean) => void
}

/** Mailbox holds the oldest frame the compositor has yet to commit or show, and the newest. */
const MAILBOX_FRAMES = 2

/**
 * Replaced frames whose commit has yet to arrive. A compositor commits each ticket soon after the
 * guest presents it, so only a guest that never commits reaches this.
 */
const REPLACED_TICKET_LIMIT = 1024

/**
 * A page tick publishes a ready bitmap once its binding authorizes the frame.
 *
 * A FIFO surface holds one frame. A mailbox surface never refuses one: a third frame replaces the
 * newest, and the oldest gives way once a newer one is ready and committed. Dropping the oldest
 * any sooner would let a fast guest replace every frame before its commit arrives, and show none.
 *
 * A compositor may hold a commit back until the one before is answered. So an overtaken frame is
 * answered while it still waits: a hidden page has no tick to publish it, and the newer commits
 * would pile up behind it.
 */
export class FrameSlot implements DisplayFrameListener {
  /** Oldest first. */
  #pending: Submission[] = []
  readonly #replaced = new Set<number>()
  readonly #published = new Set<object>()

  constructor(
    private readonly mode: PresentMode,
    private readonly live: () => boolean,
    private readonly credit: () => void,
    private readonly failed: (message: string) => void,
  ) {}

  get available(): boolean {
    return this.mode === PresentMode.mailbox || this.#pending.length === 0
  }

  /** Called before the next frame is staged, so a surface never holds more than its share. */
  makeRoom(): void {
    if (this.#pending.length < MAILBOX_FRAMES) return
    this.#replace(this.#pending.pop()!)
    const oldest = this.#pending[0]!
    oldest.overtaken = true
    if (oldest.committed) answer(oldest, true)
  }

  stage(
    ticket: number,
    bitmap: StagedGpuBitmap,
    validation: Promise<readonly (GPUError | null)[]>,
  ): void {
    const identity = {}
    // A direct frame already has page authorization. Native scopes can settle behind
    // unrelated queue submissions, so keep reporting their errors asynchronously.
    const submission: Submission = {
      ticket,
      bitmap,
      identity,
      ready: ticket === NO_PRESENT_TICKET,
      settled: false,
      committed: ticket === NO_PRESENT_TICKET,
      overtaken: false,
    }
    this.#pending.push(submission)
    this.#retireOlder(submission)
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
    if (this.#published.delete(identity)) {
      if (error !== undefined && this.live()) this.failed(error)
      return
    }
    const pending = this.#pending.find((submission) => submission.identity === identity)
    if (!pending) return
    pending.settled = true
    if (error === undefined) {
      pending.ready = true
      this.#retireOlder(pending)
      return
    }
    this.failed(error)
    this.#cancel(pending)
  }

  commit(ticket: number, reply: (published: boolean) => void): void {
    if (ticket === NO_PRESENT_TICKET) return reply(false)
    // The compositor releases the buffer and answers the frame callbacks of a replaced frame too.
    if (this.#replaced.delete(ticket)) return reply(true)
    const pending = this.#pending.find((submission) => submission.ticket === ticket)
    if (!pending || pending.committed) return reply(false)
    pending.committed = true
    pending.answer = reply
    if (pending.overtaken) answer(pending, true)
    this.#retireOlder(pending)
  }

  abandon(ticket: number): boolean {
    if (ticket === NO_PRESENT_TICKET) return false
    if (this.#replaced.delete(ticket)) return true
    const pending = this.#pending.find((submission) => submission.ticket === ticket)
    if (!pending) return false
    this.#cancel(pending)
    return true
  }

  cancel(): void {
    for (let dropped = this.drop(); dropped > 0; dropped--) this.credit()
  }

  /** Returns how many frames it dropped. */
  drop(): number {
    this.#published.clear()
    this.#replaced.clear()
    const pending = this.#pending
    this.#pending = []
    for (const submission of pending) discard(submission, false)
    return pending.length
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
      if (!pending.settled) this.#published.add(pending.identity)
      answer(pending, true)
    } catch (error) {
      this.failed(String(error))
      answer(pending, false)
    }
    this.credit()
  }

  /** Leaves a publishable frame as the oldest, so a tick only looks there. */
  #retireOlder(newer: Submission): void {
    if (!isPublishable(newer)) return
    for (const older of this.#pending.splice(0, this.#pending.indexOf(newer))) this.#replace(older)
  }

  #replace(submission: Submission): void {
    if (!submission.committed) this.#rememberReplaced(submission.ticket)
    discard(submission, true)
    this.credit()
  }

  #rememberReplaced(ticket: number): void {
    this.#replaced.add(ticket)
    if (this.#replaced.size <= REPLACED_TICKET_LIMIT) return
    for (const oldest of this.#replaced) {
      this.#replaced.delete(oldest)
      return
    }
  }

  #cancel(submission: Submission): void {
    this.#pending.splice(this.#pending.indexOf(submission), 1)
    discard(submission, false)
    this.credit()
  }
}

function isPublishable(submission: Submission): boolean {
  return submission.ready && submission.committed
}

function answer(submission: Submission, published: boolean): void {
  submission.answer?.(published)
  submission.answer = undefined
}

function discard(submission: Submission, published: boolean): void {
  submission.bitmap.discard()
  answer(submission, published)
}
