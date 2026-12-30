/** Several tabs with one workspace: who leads, and what the others see of it. */
import type { RuntimeStartupObserver } from "./files.ts"
import type { RootedFilesystem } from "./rooted.ts"
import type { BootedTerminal } from "./terminals.ts"

/** What this page is to the workspace. */
export const PresenceRole = Object.freeze({
  /** Asking whether another page leads. */
  Joining: "joining",
  /** No page leads as far as this visible page can tell: its runtime is starting. */
  Starting: "starting",
  /** Another page leads; this page waits for that leader to go. */
  Follower: "follower",
  /** This page's runtime holds the workspace's storage. */
  Leader: "leader",
  /** This page leads, but its runtime let go of storage while the page is hidden. */
  Parked: "parked",
  /**
   * Presence ended: `leave()`, a failed start, a faulted runtime, or the app disposed it. After a
   * loss of the site's storage the page needs a reload.
   */
  Ended: "ended",
} as const)

export type PresenceRole = (typeof PresenceRole)[keyof typeof PresenceRole]

/** What a starting page or a follower waits for. */
export const PresenceWait = Object.freeze({
  /** Starting: this page still owns an earlier runtime. The start callback has not run. */
  Retirement: "retirement",
  /** Follower: the leader's runtime is still starting. */
  Leader: "leader",
  /**
   * Starting: another page has held the storage for a while without announcing itself, which a
   * suspended page does. This page keeps waiting and leads once the storage frees.
   */
  SuspendedLeader: "suspended-leader",
  /** Follower: the leader runs another version of Waffle. */
  OtherVersion: "other-version",
} as const)

export type PresenceWait = (typeof PresenceWait)[keyof typeof PresenceWait]

export interface PresenceState {
  readonly role: PresenceRole
  readonly wait?: PresenceWait
  /** The page a follower follows, or this page's own id while it leads. */
  readonly leaderId?: string
  /** Why presence ended, when a start failed or the runtime lost its workspaces to a fault. */
  readonly error?: Error
}

/** What presence hands the app's start function. */
export interface PresenceStartup {
  /**
   * Pass as `workspaceOwnership.signal`: it aborts a start that another page's leadership made
   * moot, or that the page abandoned.
   */
  readonly signal: AbortSignal
  /**
   * Pass as `onStartupStage`, after any observer of your own: the page leads from the moment its
   * runtime holds the workspace lock.
   */
  readonly onStartupStage: RuntimeStartupObserver
}

/** What presence needs of the runtime the app starts. A `Runtime` is one. */
export interface LeaderRuntime {
  dispose(): Promise<void>
}

export interface JoinWorkspaceOptions {
  /** The emulator state this page can restore when it follows another page. */
  readonly terminalFormat?: string
  /**
   * Start this page's runtime for the workspace, with `onBusy: "wait"`. Presence calls it when
   * no other page leads, and again after this page's runtime was superseded.
   * A start that fails or is aborted disposes what it created before it rejects.
   */
  readonly start: (startup: PresenceStartup) => Promise<LeaderRuntime>
}

/** The leader's tenure, from taking storage until it parks, loses storage or leaves. */
export interface LeaderLease {
  /** Aborts on park, loss of storage and `leave()`; never because a page lock was dropped. */
  readonly signal: AbortSignal
  /**
   * Serve followers' views for this tenure: `grants` answers what the follower whose view has
   * that id may use. Pages that follow already get their terminals now. Call again
   * to change what is granted: every attached view gains and loses terminals to match. Views end
   * with the tenure, and a later tenure serves nothing until `serve` is called on its lease.
   */
  serve(grants: GrantFollower): void
  /** Send a small app-defined state to every follower's view now, and to every later one. */
  publish(state: JsonValue): void
}

/** A page's membership in a workspace's presence. */
export interface WorkspacePresence {
  readonly state: PresenceState
  /** Called with each new state. */
  onChange: ((state: PresenceState) => void) | undefined
  /** This page's tenure while it leads. */
  readonly lease: LeaderLease | undefined
  /**
   * This page's view of the leader while it follows one of the same revision. It stays the same
   * object while the page follows that leader. Its terminals are those that the leader serves. While
   * this page is hidden they stand still, and they go on once it is shown.
   */
  readonly view: RuntimeView | undefined
  /**
   * Dispose this page's runtime, if it started one, and stop taking part. Rejects like the runtime's
   * `dispose()` when that fails, with `OWNER_LOST` when files were not saved. The page has left even then.
   */
  leave(): Promise<void>
}

/** What a leader grants each follower, by the id of its view. */
export type GrantFollower = (viewer: { readonly id: string }) => ViewGrants

/** What a view may use. */
export interface ViewGrants {
  readonly terminals?: readonly TerminalGrant[]
}

/** The grid after applying this resize and before parsing output byte `at` (counted from zero). */
export interface TerminalPosition {
  readonly at: number
  readonly cols: number
  readonly rows: number
  /** Starts at zero. Two changes at the same byte have different generations. */
  readonly generation: number
}

/** An emulator and its history after parsing exactly `at` bytes of local output. */
export interface TerminalCheckpoint extends TerminalPosition {
  /** Opaque emulator state. At least one byte and at most the supplied maxBytes. */
  readonly state: Uint8Array
}

export interface TerminalCheckpointProvider {
  readonly format: string
  /** Return undefined if the emulator cannot supply a consistent state within the limit. */
  capture(options: {
    readonly signal: AbortSignal
    readonly maxBytes: number
  }): TerminalCheckpoint | undefined | Promise<TerminalCheckpoint | undefined>
}

/** Start afresh on a cut, restore a state when present, otherwise apply the grid. Then write bytes once. */
export type TerminalFrame = TerminalPosition & {
  readonly bytes: Uint8Array
  /** True on the last frame of an answer, after all bytes and resizes available at reply time. */
  readonly isCurrent: boolean
} & (
    | { readonly isCut: true; readonly state?: never; readonly format?: never }
    | { readonly isCut: false; readonly state: Uint8Array; readonly format: string }
    | { readonly isCut: false; readonly state?: never; readonly format?: never }
  )

export interface ShareTerminalOptions {
  /** Asked only on first read or after a gap, for a view that understands this format. */
  readonly checkpoint?: TerminalCheckpointProvider
  /**
   * Bytes of recent output kept for a view that comes later. Defaults to 64 KiB. Once a view has
   * shown the terminal, at least 1 MiB is kept, so that it can be slow or hidden for a while.
   */
  readonly scrollbackBytes?: number
  /** A name viewers can show for the terminal. */
  readonly title?: string
}

/** @public A package entry exports it because public signatures name it. */
export interface SurfaceView {
  readonly id: string
}

/** @public The leader's endpoint for a shared terminal. */
export interface SharedTerminalLocal extends BootedTerminal {
  /** Every effective size, including those chosen by other typists. Apply it at this byte. */
  onSize: ((position: TerminalPosition) => void) | undefined
  /**
   * Send a terminal emulator reply without taking size control. Returns the number of bytes
   * accepted. Retry the remainder after writable() if the terminal accepts zero bytes.
   */
  reply(bytes: Uint8Array): number
}

/**
 * @public A terminal the leader page shares with views of its runtime; `shareTerminal` from
 * `@waffle-os/runtime/workspaces` makes one.
 */
export interface SharedTerminal {
  readonly id: string
  readonly title: string
  /**
   * Read local.output to EOF, cancel it to let Waffle drain it, or close local. The wait
   * starts when local observes the end. Resolves when every view has queued its final
   * frames or detached, or after ten seconds. Keep the grant until then. Never rejects.
   */
  readonly settled: Promise<void>
  /**
   * The leader's own end of the terminal: attach the leader's UI to it in place of the terminal.
   * Its reads pace the terminal's output, its input and size count as the leader's, and closing
   * it closes the terminal.
   */
  readonly local: SharedTerminalLocal
}

/** @public One shared terminal a view may watch, and whether it may type into it. */
export interface TerminalGrant {
  readonly terminal: SharedTerminal
  readonly writable: boolean
}

/** @public Closing a remote terminal detaches this view only. */
export interface RemoteTerminal {
  readonly id: string
  readonly title: string
  /** The view may only watch: `write` accepts nothing. */
  readonly readOnly: boolean
  /**
   * Ordered screen starts, size changes and output. A frame can have zero bytes.
   * On terminal EOF or local close, keep reading queued frames until the stream closes.
   * Revoked or changed grants fail with VfsErrnoError (EACCES), leader loss with EPIPE.
   * Both discard unread frames and reject reader.closed even while the app applies a frame.
   * A final answer sent before withdrawal or expiry still drains normally. A hidden view
   * disconnected at EOF gets EACCES when shown again even if the grant was kept.
   */
  readonly output: ReadableStream<TerminalFrame>
  /**
   * Queue input for the leader. Returns the bytes accepted, 0 while 16 KiB are on their way or this
   * page is hidden. Bytes accepted before the page hid still reach the terminal.
   */
  write(bytes: Uint8Array): number
  /** Resolves once `write` accepts bytes again; rejects once the view's end is closed. */
  writable(): Promise<void>
  /** This view's size. It applies once this view has typed, until another party types. */
  resize(cols: number, rows: number): void
  close(): void
  closeAndDrain(): Promise<void>
}

export interface RuntimeView {
  readonly filesystem?: RootedFilesystem
  /**
   * The terminals this view may use now. An ended terminal omitted from the leader's grants
   * before the leader sends this view's final answer counts as revoked.
   */
  readonly terminals: readonly RemoteTerminal[]
  readonly surfaces: readonly SurfaceView[]
  /** What the leader last published with `lease.publish`, for a follower's view. */
  readonly state: JsonValue | undefined
  /**
   * Called after removed terminals have stopped accepting input and their streams have
   * begun closing or failed. Let each reader drain or report its error after removal.
   */
  onTerminalsChange: ((terminals: readonly RemoteTerminal[]) => void) | undefined
  /** Called with each state the leader publishes. */
  onStateChange: ((state: JsonValue) => void) | undefined
  disconnect(): void
}

/**
 * @public Re-exported from `@waffle-os/runtime/workspaces` so apps can type metadata values.
 * A value JSON can carry exactly: no `undefined`, functions, non-finite numbers or class instances.
 */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue }

/** Take part in `workspace`'s presence from this page. */
export type JoinWorkspace = (workspace: string, options: JoinWorkspaceOptions) => WorkspacePresence

/**
 * Share `terminal` with views of this page's runtime. The share takes the terminal's output
 * reader, so attach the leader's UI to the returned `local` from then on. It is the only place
 * the terminal is resized: attaching a view never resizes it, and the party that typed last
 * decides its size.
 */
export type ShareTerminal = (
  terminal: BootedTerminal,
  options?: ShareTerminalOptions,
) => SharedTerminal
