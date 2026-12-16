/**
 * The leader page's views: every view of its runtime, whatever carries it, is served and revoked
 * here. A view gets `init` only after it said `ready`, then a `reset` of each terminal, then live
 * output within its window. See docs/guides/runtime-views.md.
 */
import { Errno, VfsErrnoError } from "../errno.js"
import type { JsonValue, SurfaceView, TerminalGrant } from "../public/types.js"
import {
  terminalShareOf,
  type MirrorViewer,
  type TerminalMirror,
  type TerminalShare,
} from "./terminal-share.js"
import {
  decodeViewerMessage,
  ViewMessageKind,
  ViewRevokeReason,
  type LeaderMessage,
  type ViewerMessage,
  type ViewLink,
} from "./view-protocol.js"

/** What a view may use. */
export interface ViewGrants {
  readonly terminals?: readonly TerminalGrant[]
}

/** What a view's `init` carries besides its terminals. */
export interface ViewExtras {
  readonly surfaces?: readonly SurfaceView[]
  readonly fsPort?: MessagePort
}

interface Grant {
  readonly share: TerminalShare
  readonly writable: boolean
}

/** Resolve grants to the shares behind them, refusing a terminal `shareTerminal` did not make. */
function resolveGrants(grants: ViewGrants): Grant[] {
  return Array.from(grants.terminals ?? [], ({ terminal, writable }) => {
    const share = terminalShareOf(terminal)
    if (!share)
      throw new VfsErrnoError(Errno.EINVAL, "A view can only be granted a shared terminal")
    return { share, writable: Boolean(writable) }
  }).filter(({ share }) => !share.done)
}

/** One view the leader serves over one link. */
class ServedView implements MirrorViewer {
  private readonly mirrors = new Map<string, TerminalMirror>()
  private readonly unlisten = new Map<string, () => void>()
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

  /** Bring the view's terminals in line with `grants`. */
  update(grants: readonly Grant[]): void {
    const wanted = new Set(grants.map(({ share }) => share.id))
    for (const id of Array.from(this.mirrors.keys())) if (!wanted.has(id)) this.remove(id)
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
      this.detach(message.term)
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

  /** End the view: close every mirror, tell the viewer why unless it left, close the link. */
  end(reason: ViewRevokeReason, message: string, tell: boolean): void {
    if (this.over) return
    if (tell) this.send({ kind: ViewMessageKind.Revoked, reason, message })
    this.over = true
    for (const id of Array.from(this.mirrors.keys())) this.drop(id)
    this.link.close()
  }

  private terminal(
    message: Exclude<
      ViewerMessage,
      { kind: typeof ViewMessageKind.Ready | typeof ViewMessageKind.Detach }
    >,
  ): void {
    const mirror = this.mirrors.get(message.term)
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

  private add({ share, writable }: Grant): TerminalMirror {
    const mirror = share.mirror(this, writable)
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

  private detach(term: string | undefined): void {
    if (term === undefined) this.registry.revoke(this.id, ViewRevokeReason.Gone, "", false)
    else this.drop(term)
  }
}

/**
 * Every view one owner serves: a runtime's `createViewPort` views, or a leader lease's
 * followers. `revokeAll` ends them in one place.
 */
export class ViewRegistry {
  private readonly views = new Map<string, ServedView>()
  private state: JsonValue | undefined
  private closed: { readonly reason: ViewRevokeReason; readonly message: string } | undefined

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
    if (this.closed) {
      extras.fsPort?.close()
      view.end(this.closed.reason, this.closed.message, true)
      return () => {}
    }
    let resolved: Grant[]
    try {
      resolved = resolveGrants(grants())
    } catch (error) {
      extras.fsPort?.close()
      view.end(ViewRevokeReason.Refused, messageOf(error), true)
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
      let resolved: Grant[]
      try {
        resolved = resolveGrants(grants({ id }))
      } catch (error) {
        this.revoke(id, ViewRevokeReason.Refused, messageOf(error))
        continue
      }
      view.update(resolved)
    }
  }

  /** Send `state` to every view, and with every later `init`. */
  publish(state: JsonValue): void {
    this.state = state
    for (const view of Array.from(this.views.values()))
      view.send({ kind: ViewMessageKind.State, state })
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

const PORT_VIEWS_ENDED = "The runtime that issued this view ended"
const PORT_VIEWS_SUPERSEDED = "The runtime that issued this view lost its workspaces"

/**
 * A runtime's `createViewPort` views, in the page that owns the runtime. Each port's view is
 * served once its viewer said `ready` and the kernel answered for its filesystem grant.
 */
export class PortViews {
  private readonly registry = new ViewRegistry()
  private next = 0

  servePort(port: MessagePort, grants: ViewGrants, extras: Promise<ViewExtras>): void {
    const id = `port-${++this.next}`
    const link: ViewLink<LeaderMessage> = {
      post: (message, transfer = []) => port.postMessage(message, transfer),
      close: () => {
        port.onmessage = null
        port.close()
      },
    }
    const ready = Promise.withResolvers<void>()
    let receive: ((data: unknown) => void) | undefined
    port.onmessage = (event: MessageEvent) => {
      if (receive) receive(event.data)
      else if (decodeViewerMessage(event.data)?.kind === ViewMessageKind.Ready) ready.resolve()
    }
    // Nothing goes to the viewer before `ready`, a refusal included; a refusal that comes
    // first waits for it.
    extras.catch(() => {})
    void ready.promise
      .then(() => extras)
      .then(
        (resolved) => {
          receive = this.registry.attach(id, link, () => grants, resolved)
        },
        (error: unknown) => {
          link.post({
            kind: ViewMessageKind.Revoked,
            reason: ViewRevokeReason.Refused,
            message: messageOf(error),
          })
          link.close()
        },
      )
  }

  end(superseded: boolean): void {
    if (superseded) this.registry.revokeAll(ViewRevokeReason.Superseded, PORT_VIEWS_SUPERSEDED)
    else this.registry.revokeAll(ViewRevokeReason.Shutdown, PORT_VIEWS_ENDED)
  }
}
