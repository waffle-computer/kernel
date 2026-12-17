/**
 * How a follower learns that its leader is gone: through the leader liveness lock, or by asking
 * when its locks do not show that lock. See ADR 013.
 */
import { holdLock, isAbortError, lockFree } from "./leader-liveness.js"
import { StorageVerdict } from "./presence-protocol.js"

/** What the follower's locks show of the leader's liveness lock. */
const LeaderSight = Object.freeze({
  /** The browser has not answered yet. */
  Looking: "looking",
  /** The leader holds it: its grant to the follower means the leader is gone. */
  Seen: "seen",
  /** It is free although the leader says it leads, so the follower asks the leader instead. */
  Unseen: "unseen",
} as const)
type LeaderSight = (typeof LeaderSight)[keyof typeof LeaderSight]

/** What a follower does about its leader. Each watch ends with one of the last three at most. */
export interface LeaderWatchEvents {
  /** The leader's lock shows, so its views can be served. */
  seen(): void
  /** Ask the leader whether it is there and whether its storage is still its own. */
  ask(): void
  /** The leader is gone, or let go of storage: look for another. */
  gone(): void
  /**
   * This document's locks and storage are from before the site's data was cleared: they are the
   * lost leader's, or they miss a leader whose storage is good.
   */
  outdated(): void
  /** The browser refused the lock for good. */
  failed(error: unknown): void
}

/**
 * Follows one leader until it is gone.
 *
 * A leader says `here` only while it holds its liveness lock, so a lock found free then belongs to
 * another lock manager: Chromium gives pages opened after the site's data was cleared a new one.
 * One of the two pages is from before that clear, and the leader can tell which by checking its
 * storage. If it is gone, the leader's runtime ends and says so once its handles are closed. Only
 * then is it safe to lead: closing a handle from before the clear deletes the files written since.
 * If it is intact and the lock still does not show, this page is the old one.
 *
 * The leader may also have closed or been frozen since. A leader that says nothing for `silentMs`
 * after a question is given up.
 */
export class LeaderWatch {
  private sight: LeaderSight = LeaderSight.Looking
  private readonly control = new AbortController()
  private silence: ReturnType<typeof setTimeout> | undefined
  /** The leader said something since the last question. */
  private answered = false
  /** What the leader said of its storage while the browser had not answered. */
  private early: StorageVerdict | undefined
  /** The leader's storage is its own, so a lock that still does not show outdates this page. */
  private confirmed = false
  private over = false

  constructor(
    private readonly locks: Pick<LockManager, "request">,
    private readonly name: string,
    private readonly silentMs: number,
    private readonly events: LeaderWatchEvents,
  ) {
    void this.look()
  }

  get sees(): boolean {
    return this.sight === LeaderSight.Seen
  }

  /** The leader said `here`. */
  heard(): void {
    this.answered = true
  }

  /** The leader said what became of its storage. */
  verdict(verdict: StorageVerdict): void {
    this.heard()
    if (this.sight === LeaderSight.Looking) this.early = verdict
    else if (this.sight === LeaderSight.Seen) this.verdictSeen(verdict)
    else this.verdictUnseen(verdict)
  }

  stop(reason?: Error): void {
    this.over = true
    clearTimeout(this.silence)
    this.control.abort(reason)
  }

  private async look(): Promise<void> {
    this.sight = LeaderSight.Looking
    clearTimeout(this.silence)
    let free: boolean
    try {
      free = await lockFree(this.locks, this.name, "shared")
    } catch (error) {
      this.refused(error)
      return
    }
    if (this.over) return
    const { early } = this
    this.early = undefined
    if (free) this.unseen(early)
    else this.seen(early)
  }

  private seen(early: StorageVerdict | undefined): void {
    this.sight = LeaderSight.Seen
    holdLock(this.locks, this.name, "shared", this.control.signal).then(
      (held) => {
        held.release()
        this.finish(() => this.events.gone())
      },
      (error: unknown) => this.refused(error),
    )
    this.events.seen()
    if (early) this.verdictSeen(early)
  }

  /** The lock tells when the leader lets go, so only a loss matters: this page shares it. */
  private verdictSeen(verdict: StorageVerdict): void {
    if (verdict === StorageVerdict.Lost) this.finish(() => this.events.outdated())
  }

  private unseen(early: StorageVerdict | undefined): void {
    if (this.confirmed) {
      this.finish(() => this.events.outdated())
      return
    }
    this.sight = LeaderSight.Unseen
    if (early === StorageVerdict.Released) this.verdictUnseen(early)
    else this.ask()
  }

  private verdictUnseen(verdict: StorageVerdict): void {
    if (verdict === StorageVerdict.Released) {
      this.finish(() => this.events.gone())
      return
    }
    if (verdict !== StorageVerdict.Held) return
    this.confirmed = true
    void this.look()
  }

  private ask(): void {
    this.answered = false
    this.silence = setTimeout(() => {
      if (this.answered) this.ask()
      else this.finish(() => this.events.gone())
    }, this.silentMs)
    this.events.ask()
  }

  /** The browser ended a lock request with an error. Its `AbortError` is not the leader's doing. */
  private refused(error: unknown): void {
    this.finish(() => (isAbortError(error) ? this.events.gone() : this.events.failed(error)))
  }

  private finish(event: () => void): void {
    if (this.over) return
    this.stop()
    event()
  }
}
