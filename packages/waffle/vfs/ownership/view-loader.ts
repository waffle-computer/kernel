/**
 * Views between pages, loaded on first use. A leader loads the code that serves followers when
 * it first serves, publishes or hears a follower's `ready`; a follower loads the code that views
 * a leader when it first attaches. A page that does none of these never loads it. A follower's
 * `RuntimeView` exists at once, before that code has loaded. See docs/guides/runtime-views.md.
 */
import type { JsonValue } from "../public/types.js"
import { ObservedView } from "./observed-view.js"
import type { FollowerView, GrantFollower, LeaderViews, ViewHost } from "./presence-views.js"
import type { ViewRevokeReason } from "./view-revoke.js"

type LoadViews = () => Promise<typeof import("./presence-views.js")>
const importViews: LoadViews = () => import("./presence-views.js")

/**
 * One leader lease's follower views. What the lease is asked before the code loads is kept and
 * replayed in order once it has: the grants, the state and the followers that said `ready`. A
 * lease that ends first takes nothing more, and once loaded only tells those followers it ended.
 */
export class LazyLeaderViews {
  private views: LeaderViews | undefined
  private loading = false
  private grants: GrantFollower | undefined
  private state: { readonly value: JsonValue } | undefined
  private readonly waiting = new Set<string>()
  private ending: { readonly reason: ViewRevokeReason; readonly message: string } | undefined

  constructor(
    private readonly host: ViewHost,
    private readonly loadViews: LoadViews = importViews,
  ) {}

  serve(grants: GrantFollower): void {
    if (this.ending) return
    if (this.views) {
      this.views.serve(grants)
      return
    }
    this.grants = grants
    this.load()
  }

  publish(state: JsonValue): void {
    if (this.ending) return
    if (this.views) {
      this.views.publish(state)
      return
    }
    this.state = { value: state }
    this.load()
  }

  ready(viewerId: string): void {
    if (this.ending) return
    if (this.views) {
      this.views.ready(viewerId)
      return
    }
    this.waiting.add(viewerId)
    this.load()
  }

  end(reason: ViewRevokeReason, message: string): void {
    if (this.ending) return
    this.ending = { reason, message }
    this.views?.end(reason, message)
  }

  private load(): void {
    if (this.loading || this.ending) return
    this.loading = true
    // A page that cannot load the code serves no follower; they wait as for a lease that has not
    // served yet. The next follower, grant or state loads it again.
    this.loadViews().then(
      ({ LeaderViews }) => this.loaded(new LeaderViews(this.host)),
      () => {
        this.loading = false
      },
    )
  }

  private loaded(views: LeaderViews): void {
    this.views = views
    const waiting = Array.from(this.waiting)
    this.waiting.clear()
    if (this.ending) {
      views.end(this.ending.reason, this.ending.message, waiting)
      return
    }
    if (this.grants) views.serve(this.grants)
    if (this.state) views.publish(this.state.value)
    for (const viewerId of waiting) views.ready(viewerId)
  }
}

/**
 * A follower's view of one leader. `view` is what the app keeps; the code that attaches it
 * loads with the first `attach()`, and attaches then if the page still wants it.
 */
export class LazyFollowerView {
  readonly view: ObservedView
  private follower: FollowerView | undefined
  private loading = false
  private wanted = false
  private over = false

  constructor(
    private readonly host: ViewHost,
    /** Say `ready` for `viewerId` to the leader on the presence channel. */
    private readonly announce: (viewerId: string) => void,
    private readonly loadViews: LoadViews = importViews,
  ) {
    this.view = new ObservedView(() => this.dispose())
  }

  attach(): void {
    if (this.over) return
    this.wanted = true
    if (this.follower) this.follower.attach()
    else this.load()
  }

  detach(): void {
    this.wanted = false
    this.follower?.detach()
  }

  dispose(): void {
    this.over = true
    this.follower?.dispose()
  }

  private load(): void {
    if (this.loading) return
    this.loading = true
    // A page that cannot load the code keeps a view with no terminals. The next attach loads it
    // again.
    this.loadViews().then(
      ({ FollowerView }) => this.loaded(new FollowerView(this.host, this.announce, this.view)),
      () => {
        this.loading = false
      },
    )
  }

  private loaded(follower: FollowerView): void {
    if (this.over) return
    this.follower = follower
    if (this.wanted) follower.attach()
  }
}
