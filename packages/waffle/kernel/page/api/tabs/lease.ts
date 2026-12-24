/** What the app can do for other tabs while its page has the volume. */
import { Errno, VfsErrnoError } from "../../../../vfs/errno.ts"
import { reportLater } from "../../own/callbacks.ts"
import type { GrantFollower, JsonValue, LeaderLease } from "../../types/tabs.ts"
import type { Published } from "./messages.ts"
import type { ViewLinks } from "./surroundings.ts"
import type { Serving } from "./terminals/serving.ts"

export const canceled = (reason: string): VfsErrnoError =>
  new VfsErrnoError(Errno.ECANCELED, reason)
const loadServing = (): Promise<Pick<typeof import("./terminals/serving.ts"), "Serving">> =>
  import("./terminals/serving.ts")

export class Lease implements LeaderLease {
  published: Published | undefined
  private grants: GrantFollower | undefined
  private serving: Serving | undefined
  private isLoading = false
  private readonly over = new AbortController()

  /** `onNews`: the other tabs have to hear something. */
  constructor(
    private readonly links: ViewLinks,
    private readonly nextCount: () => number,
    private readonly onNews: () => void,
  ) {}
  get signal(): AbortSignal {
    return this.over.signal
  }
  readonly publish = (state: JsonValue): void => {
    // The app may change its own one later. What can't be sent to another tab throws here.
    this.published = { count: this.nextCount(), state: structuredClone(state) }
    this.onNews()
  }
  readonly serve = (grants: GrantFollower): void => {
    if (this.signal.aborted) return
    this.grants = grants
    if (this.serving) this.serving.change(grants)
    else void this.load()
  }
  /** Other tabs ask for terminals only when they have heard this. */
  get isServing(): boolean {
    return this.serving !== undefined
  }
  show(viewer: string): void {
    this.serving?.show(viewer)
  }
  private async load(): Promise<void> {
    if (this.isLoading) return
    this.isLoading = true
    try {
      const { Serving } = await loadServing()
      if (this.signal.aborted || !this.grants) return
      this.serving = new Serving(this.links, this.grants, this.onNews)
      this.onNews()
    } catch (error) {
      // The app's next call tries again.
      reportLater(error)
    } finally {
      this.isLoading = false
    }
  }
  end(reason: string): void {
    this.serving?.end()
    this.over.abort(canceled(reason))
  }
}
