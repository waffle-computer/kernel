/**
 * A view's end of the view protocol: the terminals it may use and the leader's state, over a
 * `connectRuntimeView` port or a follower's channel. See docs/guides/runtime-views.md.
 */
import { Errno, VfsErrnoError } from "../errno.js"
import type {
  JsonValue,
  RemoteTerminal,
  RootedFilesystem,
  RuntimeView,
  SurfaceView,
} from "../public/types.js"
import {
  decodeLeaderMessage,
  MIRROR_INPUT_BYTES,
  TERMINAL_RESET,
  VIEW_REVISION,
  ViewMessageKind,
  ViewRevokeReason,
  type LeaderMessage,
  type TerminalInfo,
  type ViewerMessage,
  type ViewLink,
} from "./view-protocol.js"

const CLOSED = "The view of this terminal is closed"

/** Output waiting to be read, and the window credit reading it returns. */
interface Pending {
  readonly bytes: Uint8Array
  readonly credit: number
}

/**
 * One terminal as a view sees it. Output is queued as it arrives and handed to the reader one
 * chunk per read, and each read returns its bytes to the leader's window. Input is queued up to
 * `MIRROR_INPUT_BYTES` until the leader acknowledges it.
 */
export class MirroredTerminal implements RemoteTerminal {
  readonly id: string
  readonly title: string
  readonly readOnly: boolean
  readonly output: ReadableStream<Uint8Array>
  private readonly queue: Pending[] = []
  private arrived: ReturnType<typeof Promise.withResolvers<void>> | undefined
  private unacknowledged = 0
  private readonly waiters = new Set<ReturnType<typeof Promise.withResolvers<void>>>()
  /** No more output comes: the reader gets what is queued, then the end. */
  private ended = false
  /** This end is closed: nothing is sent and nothing more is read. */
  private closed = false

  constructor(
    info: TerminalInfo,
    private readonly link: Pick<ViewLink<ViewerMessage>, "post">,
    private readonly detached: (terminal: MirroredTerminal) => void,
  ) {
    this.id = info.id
    this.title = info.title
    this.readOnly = !info.writable
    this.output = new ReadableStream<Uint8Array>(
      { pull: (controller) => this.pull(controller), cancel: () => this.close() },
      { highWaterMark: 0 },
    )
  }

  /** The leader replaced the screen: a full reset, then its snapshot. */
  reset(snapshot: Uint8Array): void {
    const bytes = new Uint8Array(TERMINAL_RESET.length + snapshot.length)
    bytes.set(TERMINAL_RESET)
    bytes.set(snapshot, TERMINAL_RESET.length)
    this.enqueue({ bytes, credit: snapshot.length })
  }

  receive(bytes: Uint8Array): void {
    this.enqueue({ bytes, credit: bytes.length })
  }

  acknowledged(bytes: number): void {
    this.unacknowledged = Math.max(0, this.unacknowledged - bytes)
    for (const waiter of Array.from(this.waiters)) waiter.resolve()
    this.waiters.clear()
  }

  /** No more output: the leader removed the terminal or the view ended. */
  end(): void {
    if (this.ended) return
    this.ended = true
    this.arrived?.resolve()
    this.failWaiters()
  }

  write(bytes: Uint8Array): number {
    if (this.readOnly || this.ended || this.closed) return 0
    const count = Math.min(bytes.length, MIRROR_INPUT_BYTES - this.unacknowledged)
    if (count <= 0) return 0
    this.unacknowledged += count
    this.link.post({ kind: ViewMessageKind.Input, term: this.id, bytes: bytes.slice(0, count) })
    return count
  }

  writable(): Promise<void> {
    if (this.readOnly || this.ended || this.closed)
      return Promise.reject(new VfsErrnoError(Errno.EPIPE, CLOSED))
    if (this.unacknowledged < MIRROR_INPUT_BYTES) return Promise.resolve()
    const waiter = Promise.withResolvers<void>()
    this.waiters.add(waiter)
    return waiter.promise
  }

  resize(cols: number, rows: number): void {
    if (this.ended || this.closed) return
    this.link.post({ kind: ViewMessageKind.Resize, term: this.id, cols, rows })
  }

  /** Detach this view from the terminal; the leader and other views keep it. */
  close(): void {
    if (this.closed) return
    const live = !this.ended
    this.closed = true
    this.queue.length = 0
    this.end()
    if (live) this.link.post({ kind: ViewMessageKind.Detach, term: this.id })
    this.detached(this)
  }

  closeAndDrain(): Promise<void> {
    this.close()
    return Promise.resolve()
  }

  private enqueue(pending: Pending): void {
    if (this.ended) return
    this.queue.push(pending)
    this.arrived?.resolve()
  }

  private async pull(controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> {
    while (this.queue.length === 0 && !this.ended) {
      this.arrived = Promise.withResolvers<void>()
      await this.arrived.promise
      this.arrived = undefined
    }
    const next = this.queue.shift()
    if (!next) {
      controller.close()
      return
    }
    controller.enqueue(next.bytes)
    // An ended terminal returns nothing: the leader forgot its window, and a terminal it adds
    // again under the same id starts a new one.
    if (next.credit > 0 && !this.ended)
      this.link.post({ kind: ViewMessageKind.Credit, term: this.id, bytes: next.credit })
  }

  private failWaiters(): void {
    for (const waiter of Array.from(this.waiters))
      waiter.reject(new VfsErrnoError(Errno.EPIPE, CLOSED))
    this.waiters.clear()
  }
}

/** What a view client tells the view it serves. */
export interface ViewObserver {
  terminals(terminals: readonly RemoteTerminal[]): void
  state(state: JsonValue): void
  /** The leader ended the view, or the viewer disconnected. */
  ended(reason: ViewRevokeReason, message: string): void
}

/** What `init` carried besides terminals. */
export interface ViewInit {
  readonly surfaces: readonly SurfaceView[]
  readonly fsPort?: MessagePort
}

/**
 * One attachment's client: it turns the leader's messages into terminals and state. `init`
 * settles with the first message, or rejects if the leader refuses or revokes before it.
 */
export class ViewClient {
  readonly init: Promise<ViewInit>
  private readonly initializing = Promise.withResolvers<ViewInit>()
  private readonly terminals = new Map<string, MirroredTerminal>()
  private started = false
  private over = false

  constructor(
    private readonly link: ViewLink<ViewerMessage>,
    private readonly observer: ViewObserver,
  ) {
    this.init = this.initializing.promise
    // An attachment no one waits on must not report its refusal as unhandled.
    this.init.catch(() => {})
  }

  get list(): readonly RemoteTerminal[] {
    return Array.from(this.terminals.values())
  }

  get ended(): boolean {
    return this.over
  }

  /** The leader answered `ready` with `init`. */
  get initialized(): boolean {
    return this.started
  }

  receive(data: unknown): void {
    if (this.over) return
    const message = decodeLeaderMessage(data)
    if (!message) return
    if (message.kind === ViewMessageKind.Init) {
      this.start(message)
      return
    }
    if (message.kind === ViewMessageKind.Revoked) {
      this.finish(message.reason, message.message, false)
      return
    }
    if (this.started) this.apply(message)
  }

  /** Stop viewing: tell the leader, and end every terminal. */
  disconnect(): void {
    this.finish(ViewRevokeReason.Gone, "The view disconnected", true)
  }

  private start(message: Extract<LeaderMessage, { kind: typeof ViewMessageKind.Init }>): void {
    if (this.started) return
    this.started = true
    for (const info of message.terminals) this.add(info)
    this.initializing.resolve({
      surfaces: message.surfaces,
      ...(message.fsPort ? { fsPort: message.fsPort } : {}),
    })
    if (message.state !== undefined) this.observer.state(message.state)
    this.observer.terminals(this.list)
  }

  private apply(message: LeaderMessage): void {
    switch (message.kind) {
      case ViewMessageKind.TerminalAdded:
        this.add(message.terminal)
        this.observer.terminals(this.list)
        return
      case ViewMessageKind.TerminalRemoved:
        this.remove(message.term)
        return
      case ViewMessageKind.Reset:
        this.terminals.get(message.term)?.reset(message.snapshot)
        return
      case ViewMessageKind.Output:
        this.terminals.get(message.term)?.receive(message.bytes)
        return
      case ViewMessageKind.InputAck:
        this.terminals.get(message.term)?.acknowledged(message.bytes)
        return
      case ViewMessageKind.State:
        this.observer.state(message.state)
        return
      case ViewMessageKind.Init:
      case ViewMessageKind.Revoked:
        return
    }
  }

  private add(info: TerminalInfo): void {
    if (this.terminals.has(info.id)) return
    const terminal = new MirroredTerminal(info, this.link, (closed) => this.detached(closed))
    this.terminals.set(info.id, terminal)
  }

  private remove(id: string): void {
    const terminal = this.terminals.get(id)
    if (!terminal) return
    this.terminals.delete(id)
    terminal.end()
    this.observer.terminals(this.list)
  }

  /** This view closed its end of one terminal. */
  private detached(terminal: MirroredTerminal): void {
    if (this.terminals.get(terminal.id) !== terminal) return
    this.terminals.delete(terminal.id)
    if (!this.over) this.observer.terminals(this.list)
  }

  private finish(reason: ViewRevokeReason, message: string, tell: boolean): void {
    if (this.over) return
    this.over = true
    if (tell) this.post({ kind: ViewMessageKind.Detach })
    this.link.close()
    const terminals = Array.from(this.terminals.values())
    this.terminals.clear()
    for (const terminal of terminals) terminal.end()
    this.initializing.reject(new VfsErrnoError(Errno.EACCES, message))
    if (this.started && terminals.length > 0) this.observer.terminals([])
    this.observer.ended(reason, message)
  }

  private post(message: ViewerMessage): void {
    try {
      this.link.post(message)
    } catch {
      // A carrier that already closed has nobody left to tell.
    }
  }
}

/**
 * A `RuntimeView` that apps keep: the attachments under it come and go, and it reports their
 * terminals and the leader's state. `disconnect` ends it for good.
 */
export class ObservedView implements RuntimeView {
  terminals: readonly RemoteTerminal[] = []
  surfaces: readonly SurfaceView[] = []
  state: JsonValue | undefined
  filesystem?: RootedFilesystem
  onTerminalsChange: ((terminals: readonly RemoteTerminal[]) => void) | undefined
  onStateChange: ((state: JsonValue) => void) | undefined

  constructor(private readonly disconnected: () => void) {}

  disconnect(): void {
    this.disconnected()
  }

  terminalsChanged(terminals: readonly RemoteTerminal[]): void {
    this.terminals = terminals
    notify(this.onTerminalsChange, terminals)
  }

  stateChanged(state: JsonValue): void {
    this.state = state
    notify(this.onStateChange, state)
  }
}

/** Call an app's callback without letting its error break the view. */
function notify<T>(callback: ((value: T) => void) | undefined, value: T): void {
  try {
    callback?.(value)
  } catch (error) {
    queueMicrotask(() => {
      throw error
    })
  }
}

/** A view's filesystem, served on the port the kernel issued for it. */
export interface PortFilesystem {
  readonly root: RootedFilesystem
  close(): void
}

/**
 * Connect a `createViewPort` port: say `ready`, then wait for `init`. Rejects with `EACCES` if
 * the runtime refused the grants or ended first.
 */
export async function connectPortView(
  port: MessagePort,
  filesystem: (fsPort: MessagePort) => PortFilesystem,
): Promise<RuntimeView> {
  const link: ViewLink<ViewerMessage> = {
    post: (message) => port.postMessage(message),
    close: () => {
      port.onmessage = null
      port.close()
    },
  }
  let served: PortFilesystem | undefined
  const view = new ObservedView(() => {
    client.disconnect()
    served?.close()
  })
  const client: ViewClient = new ViewClient(link, {
    terminals: (terminals) => view.terminalsChanged(terminals),
    state: (state) => view.stateChanged(state),
    ended: () => {},
  })
  port.onmessage = (event: MessageEvent) => client.receive(event.data)
  link.post({ kind: ViewMessageKind.Ready, rev: VIEW_REVISION, viewerId: "port" })
  const init = await client.init
  view.surfaces = init.surfaces
  if (init.fsPort) {
    served = filesystem(init.fsPort)
    view.filesystem = served.root
  }
  return view
}
