/**
 * The leader page's views: every view of its runtime, whatever carries it, is served and revoked
 * here. A view gets `init` only after it said `ready`, then a `reset` of each terminal, then live
 * output within its window. See docs/guides/runtime-views.md.
 */
import { Errno, VfsErrnoError } from "../errno.js"
import type { JsonValue, SurfaceView, TerminalGrant } from "../public/types.js"
import { TerminalMirror, type MirrorViewer } from "./terminal-mirror.js"
import { terminalShareOf, type TerminalShare } from "./terminal-share.js"
import {
  decodeViewerMessage,
  VIEW_REVISION,
  ViewMessageKind,
  type LeaderMessage,
  type TerminalTarget,
  type ViewerMessage,
  type ViewLink,
} from "./view-protocol.js"
import { ViewRevokeReason } from "./view-revoke.js"

/** What a view may use. */
export interface ViewGrants {
  readonly terminals?: readonly TerminalGrant[]
}

/** What a view's `init` carries besides its terminals, and how to take it back. */
export interface ViewExtras {
  readonly surfaces?: readonly SurfaceView[]
  readonly fsPort?: MessagePort
  /** Revoke what was granted beside the terminals, such as the kernel's filesystem view. */
  readonly release?: () => void
}

/** Give back what a view was granted but never received, or no longer has. */
function releaseExtras(extras: ViewExtras): void {
  extras.fsPort?.close()
  extras.release?.()
}

interface Grant {
  readonly share: TerminalShare
  readonly writable: boolean
}

/** Why a view gets nothing. */
interface Refusal {
  readonly reason: ViewRevokeReason
  readonly message: string
}

/**
 * Resolve grants to the shares behind them, refusing a terminal `shareTerminal` did not make and
 * a terminal named twice, whose two grants could disagree.
 */
function resolveGrants(grants: ViewGrants): Grant[] {
  const seen = new Set<TerminalShare>()
  return Array.from(grants.terminals ?? [], ({ terminal, writable }) => {
    const share = terminalShareOf(terminal)
    if (!share)
      throw new VfsErrnoError(Errno.EINVAL, "A view can only be granted a shared terminal")
    if (seen.has(share))
      throw new VfsErrnoError(Errno.EINVAL, `Terminal ${share.id} is granted more than once`)
    seen.add(share)
    return { share, writable: Boolean(writable) }
  }).filter(({ share }) => !share.done)
}

/** One view the leader serves over one link. */
class ServedView implements MirrorViewer {
  private readonly mirrors = new Map<string, TerminalMirror>()
  private readonly unlisten = new Map<string, () => void>()
  /** The last copy of a terminal this view was sent: each add counts one more. */
  private generation = 0
  private release: (() => void) | undefined
  private over = false

  constructor(
    readonly id: string,
    private readonly link: ViewLink<LeaderMessage>,
    private readonly registry: ViewRegistry,
  ) {}

  /** The first message, then each terminal's scrollback. */
  start(grants: readonly Grant[], extras: ViewExtras, state: JsonValue | undefined): void {
    const mirrors = grants.map((grant) => this.add(grant))
    const { fsPort } = extras
    this.release = extras.release
    this.send(
      {
        kind: ViewMessageKind.Init,
        terminals: mirrors.map((mirror) => mirror.info),
        surfaces: extras.surfaces ?? [],
        ...(state !== undefined ? { state } : {}),
        ...(fsPort ? { fsPort } : {}),
      },
      fsPort ? [fsPort] : [],
    )
    for (const mirror of mirrors) mirror.reset()
  }

  /**
   * Bring the view's terminals in line with `grants`. A terminal whose writability changed is
   * removed and added again, so the view starts over with what it may now do.
   */
  update(grants: readonly Grant[]): void {
    const wanted = new Map(grants.map((grant) => [grant.share.id, grant.writable]))
    for (const [id, mirror] of Array.from(this.mirrors))
      if (wanted.get(id) !== mirror.writable) this.remove(id)
    for (const grant of grants) {
      if (this.mirrors.has(grant.share.id)) continue
      const mirror = this.add(grant)
      this.send({ kind: ViewMessageKind.TerminalAdded, terminal: mirror.info })
      mirror.reset()
    }
  }

  receive(data: unknown): void {
    if (this.over) return
    const message = decodeViewerMessage(data)
    if (!message) return
    if (message.kind === ViewMessageKind.Detach) {
      this.detach(message)
      return
    }
    if (message.kind === ViewMessageKind.Ready) return
    this.terminal(message)
  }

  send(message: LeaderMessage, transfer: Transferable[] = []): void {
    if (this.over) return
    try {
      this.link.post(message, transfer)
    } catch {
      this.registry.revoke(this.id, ViewRevokeReason.Gone, "The view's carrier closed")
    }
  }

  refuse(message: string): void {
    this.registry.revoke(this.id, ViewRevokeReason.Protocol, message)
  }

  /**
   * End the view: close every mirror, revoke what came with `init`, tell the viewer why unless it
   * left, and close the link.
   */
  end(reason: ViewRevokeReason, message: string, tell: boolean): void {
    if (this.over) return
    this.over = true
    if (tell) this.tell({ kind: ViewMessageKind.Revoked, reason, message })
    for (const id of Array.from(this.mirrors.keys())) this.drop(id)
    this.release?.()
    this.link.close()
  }

  /** A last word to a view that is ending: if its carrier already closed, nobody hears it. */
  private tell(message: LeaderMessage): void {
    try {
      this.link.post(message)
    } catch {
      // The viewer is gone; the view ends all the same.
    }
  }

  private terminal(
    message: Exclude<
      ViewerMessage,
      { kind: typeof ViewMessageKind.Ready | typeof ViewMessageKind.Detach }
    >,
  ): void {
    const mirror = this.current(message)
    if (!mirror) return
    switch (message.kind) {
      case ViewMessageKind.Input:
        mirror.input(message.bytes)
        return
      case ViewMessageKind.Resize:
        mirror.resize({ cols: message.cols, rows: message.rows })
        return
      case ViewMessageKind.Credit:
        mirror.credit(message.bytes)
        return
    }
  }

  /**
   * The mirror `target` names, or `undefined` for a copy the view no longer has: what was in
   * flight for it is dropped. A copy never sent breaks the protocol.
   */
  private current(target: TerminalTarget): TerminalMirror | undefined {
    const mirror = this.mirrors.get(target.term)
    if (mirror?.generation === target.gen) return mirror
    if (!this.lost(target, mirror)) this.refuse("A view named a terminal it was never sent")
    return undefined
  }

  /**
   * Whether `target` may name a copy the view was sent and has since lost: an earlier copy of a
   * terminal it still has, or an earlier copy of any terminal that has left it.
   */
  private lost({ gen }: TerminalTarget, mirror: TerminalMirror | undefined): boolean {
    const newest = mirror ? mirror.generation - 1 : this.generation
    return gen > 0 && gen <= newest
  }

  private add({ share, writable }: Grant): TerminalMirror {
    const mirror = new TerminalMirror(share, this, writable, ++this.generation)
    this.mirrors.set(share.id, mirror)
    this.unlisten.set(share.id, share.listen({ ended: () => this.remove(share.id) }))
    return mirror
  }

  private remove(id: string): void {
    if (!this.drop(id)) return
    this.send({ kind: ViewMessageKind.TerminalRemoved, term: id })
  }

  private drop(id: string): boolean {
    const mirror = this.mirrors.get(id)
    if (!mirror) return false
    this.mirrors.delete(id)
    this.unlisten.get(id)?.()
    this.unlisten.delete(id)
    mirror.close()
    return true
  }

  private detach(message: Extract<ViewerMessage, { kind: typeof ViewMessageKind.Detach }>): void {
    if (!("term" in message)) {
      this.registry.revoke(this.id, ViewRevokeReason.Gone, "", false)
      return
    }
    if (this.current(message)) this.drop(message.term)
  }
}

/**
 * Every view one owner serves: a runtime's `createViewPort` views, or a leader lease's
 * followers. `revokeAll` ends them in one place.
 */
export class ViewRegistry {
  private readonly views = new Map<string, ServedView>()
  private state: JsonValue | undefined
  private closed: Refusal | undefined

  /** `forgotten` hears each view that ended, for whatever reason. */
  constructor(private readonly forgotten: (id: string) => void = () => {}) {}

  get size(): number {
    return this.views.size
  }

  has(id: string): boolean {
    return this.views.has(id)
  }

  /**
   * Serve a view that said `ready`: `init` and a scrollback of each granted terminal. Grants
   * that throw or that the registry refuses, or a registry already closed, revoke it at once.
   * Answers its receiver.
   */
  attach(
    id: string,
    link: ViewLink<LeaderMessage>,
    grants: () => ViewGrants,
    extras: ViewExtras = {},
  ): (data: unknown) => void {
    const view = new ServedView(id, link, this)
    const resolved = this.resolve(grants)
    if (!Array.isArray(resolved)) {
      releaseExtras(extras)
      view.end(resolved.reason, resolved.message, true)
      this.forgotten(id)
      return () => {}
    }
    this.views.get(id)?.end(ViewRevokeReason.Gone, "Replaced by a newer view", true)
    this.views.set(id, view)
    view.start(resolved, extras, this.state)
    return (data) => view.receive(data)
  }

  /** Grant each view what `grants` answers for it now, adding and removing terminals. */
  update(grants: (viewer: { readonly id: string }) => ViewGrants): void {
    for (const [id, view] of Array.from(this.views)) {
      const resolved = this.resolve(() => grants({ id }))
      if (Array.isArray(resolved)) view.update(resolved)
      else this.revoke(id, resolved.reason, resolved.message)
    }
  }

  /** Send `state` to every view, and with every later `init`. */
  publish(state: JsonValue): void {
    this.state = state
    for (const view of Array.from(this.views.values()))
      view.send({ kind: ViewMessageKind.State, state })
  }

  /** What `grants` answers now, or why a view gets nothing. */
  private resolve(grants: () => ViewGrants): Grant[] | Refusal {
    if (this.closed) return this.closed
    try {
      return resolveGrants(grants())
    } catch (error) {
      return { reason: ViewRevokeReason.Refused, message: messageOf(error) }
    }
  }

  revoke(id: string, reason: ViewRevokeReason, message: string, tell = true): void {
    const view = this.views.get(id)
    if (!view) return
    this.views.delete(id)
    view.end(reason, message, tell)
    this.forgotten(id)
  }

  /** Revoke every view, and every later one with the same reason. */
  revokeAll(reason: ViewRevokeReason, message: string): void {
    this.closed ??= { reason, message }
    for (const id of Array.from(this.views.keys())) this.revoke(id, reason, message)
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Tell a viewer that was never served why, and close its link. */
function refuseLink(
  link: ViewLink<LeaderMessage>,
  reason: ViewRevokeReason,
  message: string,
): void {
  link.post({ kind: ViewMessageKind.Revoked, reason, message })
  link.close()
}

const wrongRevision = (rev: number): string =>
  `The view speaks protocol revision ${rev}; this runtime speaks ${VIEW_REVISION}`

const PORT_VIEWS_ENDED = "The runtime that issued this view ended"
const PORT_VIEWS_SUPERSEDED = "The runtime that issued this view lost its workspaces"

/**
 * A runtime's `createViewPort` views, in the page that owns the runtime. Each port's view is
 * served once its viewer said `ready` and the kernel answered for its filesystem grant.
 */
export class PortViews {
  private readonly registry = new ViewRegistry()
  private next = 0

  /**
   * Serve `port` once its viewer says `ready` in this build's revision and `extras` settle.
   * Nothing goes to the viewer before `ready`, a refusal included; whatever `extras` granted is
   * released if the view is refused.
   */
  servePort(port: MessagePort, grants: ViewGrants, extras: Promise<ViewExtras>): void {
    const id = `port-${++this.next}`
    const link: ViewLink<LeaderMessage> = {
      post: (message, transfer = []) => port.postMessage(message, transfer),
      close: () => {
        port.onmessage = null
        port.close()
      },
    }
    extras.catch(() => {})
    let receive: ((data: unknown) => void) | undefined
    port.onmessage = (event: MessageEvent) => {
      if (receive) {
        receive(event.data)
        return
      }
      const ready = decodeViewerMessage(event.data)
      if (ready?.kind !== ViewMessageKind.Ready) return
      receive = () => {}
      if (ready.rev !== VIEW_REVISION) {
        refuseLink(link, ViewRevokeReason.Protocol, wrongRevision(ready.rev))
        void extras.then(releaseExtras, () => {})
        return
      }
      void extras.then(
        (resolved) => {
          receive = this.registry.attach(id, link, () => grants, resolved)
        },
        (error: unknown) => refuseLink(link, ViewRevokeReason.Refused, messageOf(error)),
      )
    }
  }

  end(superseded: boolean): void {
    if (superseded) this.registry.revokeAll(ViewRevokeReason.Superseded, PORT_VIEWS_SUPERSEDED)
    else this.registry.revokeAll(ViewRevokeReason.Shutdown, PORT_VIEWS_ENDED)
  }
}
