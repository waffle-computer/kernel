/**
 * Views between pages of one workspace's presence. A follower's view listens on its own
 * `BroadcastChannel`, holds its viewer liveness lock, then says `ready` on the presence channel.
 * The leader's lease serves it there until the view or the lease ends. See
 * docs/guides/runtime-views.md and ADR 013.
 */
import { Errno, VfsErrnoError } from "../errno.js"
import type { JsonValue } from "../public/types.js"
import { holdLock, type HeldLock } from "./leader-liveness.js"
import type { ObservedView } from "./observed-view.js"
import { ViewClient } from "./view-client.js"
import {
  viewChannelName,
  viewerLockName,
  type LeaderMessage,
  type ViewerMessage,
} from "./view-protocol.js"
import { ViewRevokeReason } from "./view-revoke.js"
import { ViewRegistry, type ViewGrants } from "./view-registry.js"

/** One end of a channel between pages. */
export interface PageChannel<Message> {
  post(message: Message): void
  close(): void
}

/** What views between pages use of the page. */
export interface ViewHost {
  readonly workspace: string
  /** The protocol revision leader and follower agreed on the presence channel. */
  readonly revision: number
  readonly locks: Pick<LockManager, "request">
  /** Open the channel named `name`, calling `receive` with every message another page posts. */
  channel<Message>(name: string, receive: (data: unknown) => void): PageChannel<Message>
  newId(): string
}

/** What a leader grants each follower, by the id of its view. */
export type GrantFollower = (viewer: { readonly id: string }) => ViewGrants

const VIEWER_GONE = "The follower's page went away"
const WATCH_ENDED = "The view ended"

/**
 * The follower views one leader lease serves. A view that says `ready` before the leader serves
 * waits until it does. The leader waits on each follower's viewer liveness lock and revokes the
 * view once it is granted, since the follower's page is gone.
 */
export class LeaderViews {
  private grants: GrantFollower | undefined
  private readonly registry: ViewRegistry
  /** Followers that said `ready` before the leader served. */
  private readonly waiting = new Set<string>()
  /** Each follower's liveness watch, until its view ends. */
  private readonly watches = new Map<string, AbortController>()
  private ended = false

  constructor(private readonly host: ViewHost) {
    this.registry = new ViewRegistry((id) => this.forget(id))
  }

  /** Serve followers what `grants` answers, and grant the views already attached again. */
  serve(grants: GrantFollower): void {
    if (this.ended) return
    this.grants = grants
    this.registry.update(grants)
    for (const id of Array.from(this.waiting)) {
      this.waiting.delete(id)
      this.open(id, grants)
    }
  }

  publish(state: JsonValue): void {
    if (!this.ended) this.registry.publish(state)
  }

  /** A follower's view listens on its channel. */
  ready(viewerId: string): void {
    if (this.ended || this.watches.has(viewerId) || this.registry.has(viewerId)) return
    this.watch(viewerId)
    if (this.grants) this.open(viewerId, this.grants)
    else this.waiting.add(viewerId)
  }

  /**
   * The lease ended: revoke every view, and tell the followers still waiting, with those in
   * `waiting` that said `ready` before this code loaded.
   */
  end(reason: ViewRevokeReason, message: string, waiting: Iterable<string> = []): void {
    if (this.ended) return
    this.ended = true
    this.registry.revokeAll(reason, message)
    for (const id of new Set(Array.from(this.waiting).concat(Array.from(waiting))))
      this.open(id, () => ({}))
    this.waiting.clear()
    for (const id of Array.from(this.watches.keys())) this.forget(id)
  }

  private open(viewerId: string, grants: GrantFollower): void {
    let receive: (data: unknown) => void = () => {}
    const channel = this.host.channel<LeaderMessage>(
      viewChannelName(this.host.revision, this.host.workspace, viewerId),
      (data) => receive(data),
    )
    receive = this.registry.attach(
      viewerId,
      { post: (message) => channel.post(message), close: () => channel.close() },
      () => grants({ id: viewerId }),
    )
  }

  private watch(viewerId: string): void {
    const control = new AbortController()
    this.watches.set(viewerId, control)
    const name = viewerLockName(this.host.workspace, viewerId)
    holdLock(this.host.locks, name, "exclusive", control.signal).then(
      (held) => {
        held.release()
        if (this.watches.get(viewerId) === control) this.gone(viewerId)
      },
      () => {},
    )
  }

  private gone(viewerId: string): void {
    this.waiting.delete(viewerId)
    this.registry.revoke(viewerId, ViewRevokeReason.Gone, VIEWER_GONE, false)
    this.forget(viewerId)
  }

  private forget(viewerId: string): void {
    const watch = this.watches.get(viewerId)
    this.watches.delete(viewerId)
    watch?.abort(new VfsErrnoError(Errno.ECANCELED, WATCH_ENDED))
  }
}

/** One handshake of a follower's view with its leader. */
interface Attachment {
  readonly viewerId: string
  readonly control: AbortController
  readonly client: ViewClient
  held: HeldLock | undefined
}

/**
 * A follower's view of the one leader it follows. Attaching opens a fresh channel, takes the
 * viewer liveness lock and only then says `ready`. The view the app keeps outlives attachments:
 * the page detaches while hidden and when the leader revokes it, and attaches again once the
 * leader is ready and the page is visible. If the browser drops the viewer lock, the leader takes
 * it and drops the view without a word, so the follower attaches again at once.
 */
export class FollowerView {
  private attachment: Attachment | undefined
  /** Presence wants the view attached: between `attach()` and `detach()`. */
  private wanted = false
  /** Disposed by presence, or disconnected by the app: it never attaches again. */
  private over = false

  constructor(
    private readonly host: ViewHost,
    /** Say `ready` for `viewerId` to the leader on the presence channel. */
    private readonly announce: (viewerId: string) => void,
    readonly view: ObservedView,
  ) {}

  /**
   * The leader is ready and the page visible: attach, or say `ready` again for an attachment the
   * leader has not answered, since a leader that parked meanwhile forgot it.
   */
  attach(): void {
    if (this.over) return
    this.wanted = true
    const current = this.attachment
    if (!current) {
      this.start()
      return
    }
    if (current.held && !current.client.initialized) this.announce(current.viewerId)
  }

  /** Stop viewing until `attach()`: the page hid. */
  detach(): void {
    this.wanted = false
    this.attachment?.client.disconnect()
  }

  dispose(): void {
    this.over = true
    this.detach()
  }

  private start(): void {
    const viewerId = this.host.newId()
    let receive: (data: unknown) => void = () => {}
    const channel = this.host.channel<ViewerMessage>(
      viewChannelName(this.host.revision, this.host.workspace, viewerId),
      (data) => receive(data),
    )
    const control = new AbortController()
    const client: ViewClient = new ViewClient(
      { post: (message) => channel.post(message), close: () => channel.close() },
      {
        terminals: (terminals) => this.view.terminalsChanged(terminals),
        state: (state) => this.view.stateChanged(state),
        ended: () => this.ended(attachment),
      },
    )
    const attachment: Attachment = { viewerId, control, client, held: undefined }
    this.attachment = attachment
    receive = (data) => client.receive(data)
    const name = viewerLockName(this.host.workspace, viewerId)
    holdLock(this.host.locks, name, "exclusive", control.signal).then(
      (held) => this.held(attachment, held),
      () => client.disconnect(),
    )
  }

  private held(attachment: Attachment, held: HeldLock): void {
    if (this.attachment !== attachment) {
      held.release()
      return
    }
    attachment.held = held
    void held.lost.then(() => this.lost(attachment))
    this.announce(attachment.viewerId)
  }

  /** The browser dropped the viewer lock: the leader drops the view, so attach a new one. */
  private lost(attachment: Attachment): void {
    if (this.attachment !== attachment) return
    attachment.client.disconnect()
    if (this.wanted && !this.over) this.start()
  }

  private ended(attachment: Attachment): void {
    attachment.control.abort(new VfsErrnoError(Errno.ECANCELED, WATCH_ENDED))
    attachment.held?.release()
    if (this.attachment === attachment) this.attachment = undefined
  }
}
