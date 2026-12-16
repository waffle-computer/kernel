/**
 * Workspace presence: which page of the origin runs a workspace's runtime. The leader is the page
 * whose runtime holds the workspace's storage; it alone announces itself. Every other page follows
 * it and waits on its liveness lock, and only a visible page with no live leader starts a runtime.
 * See docs/storage.md and ADR 013.
 */
import { BroadcastChannelConstructor } from "../../proc/intrinsics/channels.js"
import { requireWebLocks } from "../diskfs/storage-availability.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { RuntimeStartupObserver } from "../runtime-bridge.js"
import { OwnerLossReason, type OwnerLoss } from "../runtime-error.js"
import { RuntimeStartupStage } from "../shared/startup-stage.js"
import { pageLifecycle, StorageChange, type PageLifecycle } from "./page-lifecycle.js"
import {
  decodePresenceMessage,
  LeaderPhase,
  leaderLockName,
  PRESENCE_REVISION,
  PresenceMessageKind,
  presenceChannelName,
  type HereMessage,
  type PresenceMessage,
} from "./presence-protocol.js"

/** What this page is to the workspace. */
export const PresenceRole = Object.freeze({
  /** Asking whether another page leads. */
  Joining: "joining",
  /** No page answered and this page is visible: its runtime is starting. */
  Starting: "starting",
  /** Another page leads; this page waits for that leader to go. */
  Follower: "follower",
  /** This page's runtime holds the workspace's storage. */
  Leader: "leader",
  /** This page leads, but its runtime let go of storage while the page is hidden. */
  Parked: "parked",
  /** Presence ended: `leave()`, a failed start, a faulted runtime, or the app disposed it. */
  Ended: "ended",
} as const)
export type PresenceRole = (typeof PresenceRole)[keyof typeof PresenceRole]

/** What a starting page or a follower waits for. */
export const PresenceWait = Object.freeze({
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
  /**
   * Start this page's runtime for the workspace, with `onBusy: "wait"`. Presence calls it when
   * no other page leads, and again after this page's runtime was superseded or its storage lost.
   * A start that fails or is aborted disposes what it created before it rejects.
   */
  readonly start: (startup: PresenceStartup) => Promise<LeaderRuntime>
}

/** The leader's tenure, from taking storage until it parks, loses storage or leaves. */
export interface LeaderLease {
  /** Aborts on park, loss of storage and `leave()`; never because a page lock was dropped. */
  readonly signal: AbortSignal
}

/** A page's membership in a workspace's presence. */
export interface WorkspacePresence {
  readonly state: PresenceState
  /** Called with each new state. */
  onChange: ((state: PresenceState) => void) | undefined
  /** This page's tenure while it leads. */
  readonly lease: LeaderLease | undefined
  /** Dispose this page's runtime, if it started one, and stop taking part. */
  leave(): Promise<void>
}

/** The channel presence talks on; a `BroadcastChannel` in a page. */
export interface PresenceChannel {
  post(message: PresenceMessage): void
  close(): void
}

/** What presence uses of the page. Tests pass their own; `joinWorkspace` passes the page's. */
export interface PresenceHost {
  readonly locks: Pick<LockManager, "request">
  readonly lifecycle: Pick<PageLifecycle, "visible" | "observe">
  /** Open the channel named `name`, calling `receive` with every message another page posts. */
  channel(name: string, receive: (data: unknown) => void): PresenceChannel
  newId(): string
  readonly revision: number
  /** How long a joining page waits for a leader to answer. */
  readonly probeWindowMs: number
  /** How long a starting page waits on held storage before it says the leader is suspended. */
  readonly suspendedLeaderMs: number
}

const PROBE_WINDOW_MS = 250
const SUSPENDED_LEADER_MS = 5_000

/** The page's own locks, channels, lifecycle and the protocol's windows. */
export function pagePresenceHost(): PresenceHost {
  return {
    locks: requireWebLocks("Web Locks API is required for workspace presence"),
    lifecycle: pageLifecycle(),
    channel(name, receive) {
      const channel = new BroadcastChannelConstructor(name)
      channel.onmessage = (event) => receive(event.data)
      return { post: (message) => channel.postMessage(message), close: () => channel.close() }
    },
    newId: () => crypto.randomUUID(),
    revision: PRESENCE_REVISION,
    probeWindowMs: PROBE_WINDOW_MS,
    suspendedLeaderMs: SUSPENDED_LEADER_MS,
  }
}

/** Take part in `workspace`'s presence from this page. */
export function joinWorkspace(workspace: string, options: JoinWorkspaceOptions): WorkspacePresence {
  return new PagePresence(workspace, options, pagePresenceHost())
}

/** A held page lock. `lost` settles only if the browser drops it, as WebKit does on suspension. */
interface HeldLock {
  release(): void
  readonly lost: Promise<void>
}

/**
 * Hold `name` in `mode` once granted. Rejects if the request is refused, aborted or dropped
 * before the grant.
 */
function holdLock(
  locks: PresenceHost["locks"],
  name: string,
  mode: LockMode,
  signal?: AbortSignal,
): Promise<HeldLock> {
  const released = Promise.withResolvers<void>()
  const granted = Promise.withResolvers<HeldLock>()
  const lost = Promise.withResolvers<void>()
  let held = false
  const options: LockOptions = signal ? { mode, signal } : { mode }
  locks
    .request(name, options, () => {
      held = true
      granted.resolve({ release: () => released.resolve(), lost: lost.promise })
      return released.promise
    })
    .then(undefined, (error: unknown) => {
      if (held) lost.resolve()
      else granted.reject(error)
    })
  return granted.promise
}

const isAbortError = (error: unknown): boolean =>
  error instanceof DOMException && error.name === "AbortError"

/** One start of this page's runtime. */
interface StartAttempt {
  readonly abort: AbortController
  /** The page was hidden during the start, which may have abandoned it. */
  hidden: boolean
  suspended: ReturnType<typeof setTimeout> | undefined
}

/** This page's leadership, from its runtime taking storage until it loses it or leaves. */
interface Leadership {
  /** Set once the start function answers. */
  runtime: LeaderRuntime | undefined
  phase: LeaderPhase
  /** The leader liveness lock, while held. */
  liveness: HeldLock | undefined
  lease: AbortController
  /** The page wants the liveness lock: not while parked, nor once leadership is over. */
  live: boolean
  /** Over: nothing re-takes or announces any more. */
  over: boolean
}

const LEFT = "This page left the workspace's presence"
const ANOTHER_LEADER = "Another page leads the workspace"
const PARKED = "The leader parked its storage"
const STORAGE_ENDED = "The leader's runtime no longer holds the workspace's storage"

/**
 * One page's part in a workspace's presence, as a state machine over `PresenceRole`.
 *
 * Joining probes and waits a window for `here`. A visible page that hears nothing starts its
 * runtime; a hidden one waits until shown. Any `here` makes a joining or starting page a follower,
 * aborting its start. A follower waits for the leader liveness lock in shared mode: the grant means
 * the leader page is gone or suspended, so it lets go at once and joins again. A starting page
 * leads from the moment its runtime holds the workspace lock: it takes the liveness lock
 * exclusively and only then announces itself. Parking lets the liveness lock go after storage,
 * and a reattach in place takes it back before announcing. A lost runtime is disposed before its
 * liveness lock goes, and `superseded` or `storage-lost` joins again.
 */
export class PagePresence implements WorkspacePresence {
  onChange: ((state: PresenceState) => void) | undefined
  private current: PresenceState = { role: PresenceRole.Joining }
  private readonly id: string
  private readonly liveness: string
  private readonly channel: PresenceChannel
  private readonly stopObserving: () => void
  private probe: ReturnType<typeof setTimeout> | undefined
  private attempt: StartAttempt | undefined
  /** The last start, settled once its runtime is ready or disposed. */
  private starts: Promise<void> = Promise.resolve()
  private leadership: Leadership | undefined
  /** Aborts the follower's wait on the liveness lock. */
  private following: AbortController | undefined
  private leaving: Promise<void> | undefined

  constructor(
    workspace: string,
    private readonly options: JoinWorkspaceOptions,
    private readonly host: PresenceHost,
  ) {
    if (typeof workspace !== "string" || workspace === "")
      throw new VfsErrnoError(Errno.EINVAL, "A workspace id is required to join its presence")
    this.id = host.newId()
    this.liveness = leaderLockName(workspace)
    this.channel = host.channel(presenceChannelName(workspace), (data) => this.receive(data))
    this.stopObserving = host.lifecycle.observe({
      visibility: (visible) => this.visibility(visible),
      storage: (change, loss) => this.storage(change, loss),
    })
    this.join()
  }

  get state(): PresenceState {
    return this.current
  }

  get lease(): LeaderLease | undefined {
    if (this.current.role !== PresenceRole.Leader) return undefined
    return this.leadership && { signal: this.leadership.lease.signal }
  }

  leave(): Promise<void> {
    this.leaving ??= this.end(undefined)
    return this.leaving
  }

  private receive(data: unknown): void {
    const message = decodePresenceMessage(data, this.host.revision)
    if (!message) return
    if (message.kind === PresenceMessageKind.Probe) {
      this.answer()
      return
    }
    if (message.leaderId !== this.id) this.heard(message)
  }

  /** A leader holding its liveness lock answers every probe. */
  private answer(): void {
    const leadership = this.leadership
    if (this.current.role !== PresenceRole.Leader || !leadership?.liveness) return
    this.announce(leadership)
  }

  /** A joining or starting page follows; a follower moves to the leader it heard. */
  private heard(message: HereMessage): void {
    const { role } = this.current
    if (role === PresenceRole.Follower) {
      this.follow(message)
      return
    }
    if (role !== PresenceRole.Joining && role !== PresenceRole.Starting) return
    if (this.leadership) return
    clearTimeout(this.probe)
    this.probe = undefined
    this.abortStart()
    this.follow(message)
    this.watchLeader()
  }

  private follow(message: HereMessage): void {
    this.update({
      role: PresenceRole.Follower,
      leaderId: message.leaderId,
      wait: followerWait(message, this.host.revision),
    })
  }

  /** Wait for the leader liveness lock: granted, the leader page is gone or suspended. */
  private watchLeader(): void {
    const control = new AbortController()
    this.following = control
    holdLock(this.host.locks, this.liveness, "shared", control.signal).then(
      (held) => {
        held.release()
        this.leaderGone(control)
      },
      (error: unknown) => {
        if (control.signal.aborted) return
        if (isAbortError(error)) this.leaderGone(control)
        else void this.end(error)
      },
    )
  }

  private leaderGone(control: AbortController): void {
    if (this.following !== control) return
    this.following = undefined
    this.join()
  }

  private join(): void {
    clearTimeout(this.probe)
    this.probe = setTimeout(() => this.silence(), this.host.probeWindowMs)
    this.channel.post({ kind: PresenceMessageKind.Probe, rev: this.host.revision })
    if (this.current.role !== PresenceRole.Joining) this.update({ role: PresenceRole.Joining })
  }

  /** No leader answered: a visible page starts; a hidden one waits until shown. */
  private silence(): void {
    this.probe = undefined
    if (this.current.role !== PresenceRole.Joining) return
    if (this.host.lifecycle.visible) this.start()
  }

  private visibility(visible: boolean): void {
    if (!visible) {
      if (this.attempt) this.attempt.hidden = true
      return
    }
    if (this.current.role === PresenceRole.Joining && !this.probe) this.join()
  }

  private start(): void {
    const attempt: StartAttempt = {
      abort: new AbortController(),
      hidden: false,
      suspended: undefined,
    }
    this.attempt = attempt
    this.update({ role: PresenceRole.Starting })
    this.starts = this.starts.then(() => this.run(attempt))
  }

  private async run(attempt: StartAttempt): Promise<void> {
    if (attempt.abort.signal.aborted) return
    let runtime: LeaderRuntime
    try {
      runtime = await this.options.start({
        signal: attempt.abort.signal,
        onStartupStage: (stage) => this.stage(attempt, stage),
      })
    } catch (error) {
      await this.startFailed(attempt, error)
      return
    }
    if (attempt !== this.attempt) {
      await runtime.dispose().catch(() => {})
      return
    }
    this.finishStart(attempt)
    this.ready(this.leadership ?? this.lead(), runtime)
  }

  private stage(attempt: StartAttempt, stage: RuntimeStartupStage): void {
    if (attempt !== this.attempt) return
    if (stage === RuntimeStartupStage.LockWaiting) {
      clearTimeout(attempt.suspended)
      attempt.suspended = setTimeout(
        () => this.suspendedLeader(attempt),
        this.host.suspendedLeaderMs,
      )
      return
    }
    if (stage !== RuntimeStartupStage.LockAcquired || this.leadership) return
    clearTimeout(attempt.suspended)
    this.lead()
  }

  private suspendedLeader(attempt: StartAttempt): void {
    if (attempt !== this.attempt || this.leadership) return
    this.update({ role: PresenceRole.Starting, wait: PresenceWait.SuspendedLeader })
  }

  private finishStart(attempt: StartAttempt): void {
    clearTimeout(attempt.suspended)
    if (this.attempt === attempt) this.attempt = undefined
  }

  private abortStart(): void {
    const attempt = this.attempt
    if (!attempt) return
    this.finishStart(attempt)
    attempt.abort.abort(new VfsErrnoError(Errno.ECANCELED, ANOTHER_LEADER))
  }

  /**
   * The start failed. One the page was hidden for may have been abandoned, so the page joins
   * again; any other ends presence with its error.
   */
  private async startFailed(attempt: StartAttempt, error: unknown): Promise<void> {
    if (attempt !== this.attempt) return
    this.finishStart(attempt)
    const leadership = this.leadership
    this.leadership = undefined
    if (leadership) await this.retire(leadership, error)
    if (this.current.role === PresenceRole.Ended) return
    if (attempt.hidden) this.join()
    else void this.end(error)
  }

  /** This page's runtime holds the workspace's storage: lead. */
  private lead(): Leadership {
    const leadership: Leadership = {
      runtime: undefined,
      phase: LeaderPhase.Starting,
      liveness: undefined,
      lease: new AbortController(),
      live: true,
      over: false,
    }
    this.leadership = leadership
    void this.takeLiveness(leadership)
    return leadership
  }

  private ready(leadership: Leadership, runtime: LeaderRuntime): void {
    leadership.runtime = runtime
    leadership.phase = LeaderPhase.Ready
    if (leadership.liveness) this.announce(leadership)
  }

  /** Take the leader liveness lock exclusively, then announce. A dropped lock is taken again. */
  private async takeLiveness(leadership: Leadership): Promise<void> {
    let held: HeldLock
    try {
      held = await holdLock(this.host.locks, this.liveness, "exclusive")
    } catch (error) {
      if (!leadership.live || leadership !== this.leadership) return
      if (isAbortError(error)) return this.takeLiveness(leadership)
      return this.lose(leadership, error)
    }
    if (!leadership.live || leadership.liveness || leadership !== this.leadership) {
      held.release()
      return
    }
    leadership.liveness = held
    void held.lost.then(() => this.livenessDropped(leadership, held))
    this.announce(leadership)
  }

  /** The browser dropped the liveness lock while the runtime still holds storage. */
  private livenessDropped(leadership: Leadership, held: HeldLock): void {
    if (!leadership.live || leadership.liveness !== held) return
    leadership.liveness = undefined
    void this.takeLiveness(leadership)
  }

  private announce(leadership: Leadership): void {
    this.channel.post({
      kind: PresenceMessageKind.Here,
      rev: this.host.revision,
      leaderId: this.id,
      phase: leadership.phase,
    })
    if (this.current.role === PresenceRole.Leader) return
    this.update({ role: PresenceRole.Leader, leaderId: this.id })
  }

  private storage(change: StorageChange, loss: OwnerLoss | undefined): void {
    const leadership = this.leadership
    if (!leadership?.runtime || leadership.over) return
    if (change === StorageChange.Parked) this.parked(leadership)
    if (change === StorageChange.Resumed) this.resumed(leadership)
    if (change === StorageChange.Ended) void this.storageEnded(leadership, loss)
  }

  /** Storage first, then the liveness lock: a visible follower may now start. */
  private parked(leadership: Leadership): void {
    if (this.current.role !== PresenceRole.Leader) return
    leadership.live = false
    leadership.lease.abort(new VfsErrnoError(Errno.ECANCELED, PARKED))
    leadership.liveness?.release()
    leadership.liveness = undefined
    this.update({ role: PresenceRole.Parked, leaderId: this.id })
  }

  /** Reattached in place: storage first, then the liveness lock, then `here`. */
  private resumed(leadership: Leadership): void {
    if (this.current.role !== PresenceRole.Parked) return
    leadership.live = true
    leadership.lease = new AbortController()
    void this.takeLiveness(leadership)
  }

  /**
   * The runtime lost its storage, or the app disposed it. A loss to another owner or of the
   * storage itself joins again; a fault, or an app's own disposal, ends presence.
   */
  private async storageEnded(leadership: Leadership, loss: OwnerLoss | undefined): Promise<void> {
    this.leadership = undefined
    await this.retire(leadership, new VfsErrnoError(Errno.ECANCELED, STORAGE_ENDED))
    if (this.current.role === PresenceRole.Ended) return
    if (loss && loss.reason !== OwnerLossReason.Fault) this.join()
    else void this.end(loss && new Error(loss.message))
  }

  private async lose(leadership: Leadership, error: unknown): Promise<void> {
    if (this.leadership === leadership) this.leadership = undefined
    await this.retire(leadership, error)
    await this.end(error)
  }

  /** End `leadership`: its lease aborts, its runtime is disposed, and then its liveness lock goes. */
  private async retire(leadership: Leadership, reason: unknown): Promise<void> {
    leadership.over = true
    leadership.live = false
    leadership.lease.abort(reason)
    await leadership.runtime?.dispose().catch(() => {})
    leadership.liveness?.release()
    leadership.liveness = undefined
  }

  /** Stop taking part: abort a start, dispose a runtime, and let every lock and the channel go. */
  private async end(error: unknown): Promise<void> {
    if (this.current.role === PresenceRole.Ended) return
    clearTimeout(this.probe)
    this.probe = undefined
    this.abortStart()
    this.following?.abort(new VfsErrnoError(Errno.ECANCELED, LEFT))
    this.following = undefined
    const leadership = this.leadership
    this.leadership = undefined
    this.stopObserving()
    this.update(
      error === undefined
        ? { role: PresenceRole.Ended }
        : { role: PresenceRole.Ended, error: asError(error) },
    )
    if (leadership) await this.retire(leadership, new VfsErrnoError(Errno.ECANCELED, LEFT))
    await this.starts
    this.channel.close()
  }

  private update(next: PresenceState): void {
    this.current = next
    try {
      this.onChange?.(next)
    } catch (error) {
      queueMicrotask(() => {
        throw error
      })
    }
  }
}

function followerWait(message: HereMessage, revision: number): PresenceWait | undefined {
  if (message.rev !== revision) return PresenceWait.OtherVersion
  if (message.phase === LeaderPhase.Starting) return PresenceWait.Leader
  return undefined
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}
