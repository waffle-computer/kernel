import type { OwnerLoss } from "../runtime-error.js"
import type { PageLifecycle, StorageParkParticipant } from "./page-lifecycle.js"

type PageWatcher = Pick<PageLifecycle, "watch">
export type ImportPageLifecycle = () => Promise<{ pageLifecycle(): PageWatcher }>

const importPageLifecycle: ImportPageLifecycle = () => import("./page-lifecycle.js")

/**
 * One filesystem's place in the page lifecycle: it parks or syncs on `hidden` and reattaches on
 * `visible`. Persistent storage does not open without it. A hidden page would keep acknowledged
 * writes in memory, where the browser may drop them, and keep the workspace from other pages, and
 * the page would not learn that the browser cleared its storage.
 */
export class LifecycleMembership {
  /** Ends the registration, with the loss that ended it, if any. */
  private end: ((loss?: OwnerLoss) => void) | undefined
  /** The filesystem stopped hearing page lifecycle changes, for good. */
  private left = false
  private readonly settled = Promise.withResolvers<void>()

  /** Holds the open: settles once the filesystem joined, or left for good. */
  readonly joined = this.settled.promise

  /** `lifecycle` replaces the page's own controller, whose code `load` fetches. */
  constructor(
    private readonly lifecycle: PageWatcher | undefined,
    private readonly load: ImportPageLifecycle = importPageLifecycle,
  ) {}

  /** Join, unless the filesystem already left. A controller that cannot load ends the opening. */
  join(participant: StorageParkParticipant, unavailable: (error: unknown) => void): void {
    if (this.lifecycle) {
      this.enter(this.lifecycle, participant)
      return
    }
    void this.load()
      .then(({ pageLifecycle }) => {
        if (!this.left) this.enter(pageLifecycle(), participant)
      })
      .catch(unavailable)
  }

  /**
   * Stop hearing page lifecycle changes: at shutdown, a failed start or a lost owner. Observers
   * hear that this storage ended, with `loss` when it was lost.
   */
  leave(loss?: OwnerLoss): void {
    this.left = true
    this.settled.resolve()
    const end = this.end
    this.end = undefined
    end?.(loss)
  }

  private enter(lifecycle: PageWatcher, participant: StorageParkParticipant): void {
    if (this.left) return
    const end = lifecycle.watch(participant)
    // Joining a hidden page can abandon the opening before `end` is kept.
    if (this.left) end()
    else this.end = end
    this.settled.resolve()
  }
}
