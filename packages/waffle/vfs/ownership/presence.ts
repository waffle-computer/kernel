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
import { VfsOwnerLostError } from "../shared/owner-lost.js"
import { RuntimeStartupStage } from "../shared/startup-stage.js"
import { LeaderLiveness, LIVENESS_RETRY_MS, lockFree, nobodyRuns } from "./leader-liveness.js"
import { LeaderWatch } from "./leader-watch.js"
import type { JsonValue, RuntimeView } from "../public/types.js"
import { pageLifecycle, StorageChange, type PageLifecycle } from "./page-lifecycle.js"
import {
  decodePresenceMessage,
  LeaderPhase,
  leaderLockName,
  PRESENCE_REVISION,
  PresenceMessageKind,
  presenceChannelName,
  StorageVerdict,
  type HereMessage,
  type PresenceMessage,
} from "./presence-protocol.js"
import type { GrantFollower, PageChannel, ViewHost } from "./presence-views.js"
import { LazyFollowerView, LazyLeaderViews } from "./view-loader.js"
import { ViewRevokeReason } from "./view-revoke.js"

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
   * loss of the site's storage only a reload of the page can join again.
   */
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
   * that id may use. Followers that attached before this call get their views now. Call again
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
   * object while the page follows that leader: its terminals come and go as the view attaches,
   * which happens while the leader is ready and this page is visible.
   */
  readonly view: RuntimeView | undefined
  /** Dispose this page's runtime, if it started one, and stop taking part. */
  leave(): Promise<void>
}

/** The channel presence talks on; a `BroadcastChannel` in a page. */
export type PresenceChannel<Message = PresenceMessage> = PageChannel<Message>

/** What presence uses of the page. Tests pass their own; `joinWorkspace` passes the page's. */
export interface PresenceHost {
  readonly locks: Pick<LockManager, "request" | "query">
  readonly lifecycle: Pick<
    PageLifecycle,
    "visible" | "observe" | "checkStorage" | "outdated" | "outdate"
  >
  /** Open the channel named `name`, calling `receive` with every message another page posts. */
  channel<Message = PresenceMessage>(
    name: string,
    receive: (data: unknown) => void,
  ): PresenceChannel<Message>
  newId(): string
  readonly revision: number
  /** How long a joining page waits for a leader to answer while the workspace's locks are held. */
  readonly probeWindowMs: number
  /**
   * How long another page may stay silent before this one counts it as suspended. A page that waits
   * on storage it holds says so and waits on; one whose locks do not show the leader gives it up.
   */
  readonly suspendedLeaderMs: number
  /** First wait before asking again for a liveness lock the browser refused. */
  readonly livenessRetryMs: number
}

const PROBE_WINDOW_MS = 250
const SUSPENDED_LEADER_MS = 5_000

/** The page's own locks, channels, lifecycle and the protocol's windows. */
export function pagePresenceHost(): PresenceHost {
  return {
    locks: requireWebLocks("Web Locks API is required for workspace presence"),
    lifecycle: pageLifecycle(),
    channel<Message>(name: string, receive: (data: unknown) => void) {
      const channel = new BroadcastChannelConstructor(name)
      channel.onmessage = (event) => receive(event.data)
      return {
        post: (message: Message) => channel.postMessage(message),
        close: () => channel.close(),
      }
    },
    newId: () => crypto.randomUUID(),
    revision: PRESENCE_REVISION,
    probeWindowMs: PROBE_WINDOW_MS,
    suspendedLeaderMs: SUSPENDED_LEADER_MS,
    livenessRetryMs: LIVENESS_RETRY_MS,
  }
}

/** Take part in `workspace`'s presence from this page. */
export function joinWorkspace(workspace: string, options: JoinWorkspaceOptions): WorkspacePresence {
  return new PagePresence(workspace, options, pagePresenceHost())
}

/** Where a leader's storage is, as its runtime's filesystem reports it. */
const LeaderStorage = Object.freeze({
  /** The runtime holds the workspace's storage. */
  Held: "held",
  /** The page is hidden and the runtime let go of storage, keeping its processes. */
  Parked: "parked",
  /** Lost to another owner, gone, or the runtime ended: for good. */
  Ended: "ended",
} as const)
type LeaderStorage = (typeof LeaderStorage)[keyof typeof LeaderStorage]

/** One start of this page's runtime. */
interface StartAttempt {
  readonly abort: AbortController
  /** The page lifecycle abandoned this start because the page hid. */
  abandoned: boolean
  suspended: ReturnType<typeof setTimeout> | undefined
  /** Set once this start's runtime holds the workspace's storage. */
  leadership: Leadership | undefined
}

/** This page's leadership, from its runtime taking storage until that runtime is gone. */
interface Leadership {
  /** Set once the start function answers with it. */
  runtime: LeaderRuntime | undefined
  /** Settles with the runtime once the start answers, or with nothing once it fails. */
  readonly started: ReturnType<typeof Promise.withResolvers<LeaderRuntime | undefined>>
  phase: LeaderPhase
  storage: LeaderStorage
  /** Why storage ended, when it ended before the start answered. */
  loss: OwnerLoss | undefined
  readonly liveness: LeaderLiveness
  tenure: Tenure
  /** Set once leadership ends: nothing takes the liveness lock or announces from then on. */
  over: boolean
  /** Settles once the runtime is disposed and the liveness lock is gone. */
  retired: Promise<void> | undefined
}

/** The leader a follower views. */
interface Followed {
  readonly leaderId: string
  readonly view: LazyFollowerView
  /** The leader announced a ready runtime. */
  ready: boolean
}

/** One tenure's lease and the follower views it serves. */
interface Tenure {
  readonly abort: AbortController
  readonly views: LazyLeaderViews
  readonly lease: LeaderLease
}

const LEFT = "This page left the workspace's presence"
const ANOTHER_LEADER = "Another page leads the workspace"
const PARKED = "The leader parked its storage"
const STORAGE_ENDED = "The leader's runtime no longer holds the workspace's storage"
const RELOAD = "Reload the page to open the workspace again."
const OUTDATED = `The site's data was cleared or replaced while this page was open. ${RELOAD}`

/** Why presence ends on a document from before the site's data was cleared. */
function outdated(): VfsOwnerLostError {
  return new VfsOwnerLostError(OUTDATED)
}

function lossError(loss: OwnerLoss): Error {
  return loss.reason === OwnerLossReason.StorageLost ? outdated() : new Error(loss.message)
}

/**
 * What presence ends with when a start failed. A kernel Worker that is lost before it takes the
 * workspace may be one this page's locks do not show: an old document that nobody told of a clear.
 */
function startError(error: unknown, loss: OwnerLoss | undefined): unknown {
  if (loss?.reason === OwnerLossReason.StorageLost) return outdated()
  if (!(error instanceof VfsOwnerLostError)) return error
  return new VfsOwnerLostError(`${error.message}. ${RELOAD}`)
}

/** Only a leadership whose runtime holds storage, and which is not over, holds the liveness lock. */
function holdsStorage(leadership: Leadership): boolean {
  return !leadership.over && leadership.storage === LeaderStorage.Held
}

/**
 * One page's part in a workspace's presence, as a state machine over `PresenceRole`.
 *
 * Joining probes and asks the browser whether the workspace or leader liveness lock is held. If
 * neither is, nobody runs the workspace and the wait ends there; otherwise it lasts a window for
 * `here`. A visible page that heard nothing then starts its runtime; a hidden one waits until
 * shown. The query only decides when to start: the workspace lock decides who owns storage. Any
 * `here` makes a joining or starting page a follower, aborting its start. A follower waits until its
 * `LeaderWatch` says that the leader page is gone or suspended, and then joins again. A starting
 * page leads from the moment its runtime holds the workspace lock. The liveness lock is held, and
 * `here` said, only while that runtime holds storage: parking lets the lock go after storage, and
 * a reattach in place takes it back before announcing. A lost runtime is disposed before its
 * liveness lock goes, and a `superseded` page then joins again. `storage-lost` ends presence for
 * the whole document: its locks may no longer be the origin's, so only a reload leads or follows
 * again. `leave()` settles once every runtime is disposed and every lock request is gone.
 */
export class PagePresence implements WorkspacePresence {
  onChange: ((state: PresenceState) => void) | undefined
  private current: PresenceState = { role: PresenceRole.Joining }
  private readonly id: string
  private readonly liveness: string
  private readonly channel: PresenceChannel
  private readonly stopObserving: () => void
  /** The window of the probe this page waits on, and what tells that probe from a later one. */
  private probe: ReturnType<typeof setTimeout> | undefined
  private attempt: StartAttempt | undefined
  /** The last start, settled once its runtime is ready or disposed. */
  private starts: Promise<void> = Promise.resolve()
  private leadership: Leadership | undefined
  /** The leadership whose storage is gone, until its runtime is disposed. */
  private losing: Leadership | undefined
  /** Leaderships being retired: `leave()` waits for all of them. */
  private readonly retirements = new Set<Promise<void>>()
  /** The follower's wait for its leader to go. */
  private watch: LeaderWatch | undefined
  /** The view of the leader this page follows, and whether that leader announced it is ready. */
  private followed: Followed | undefined
  private readonly views: ViewHost
  private ending: Promise<void> | undefined

  constructor(
    private readonly workspace: string,
    private readonly options: JoinWorkspaceOptions,
    private readonly host: PresenceHost,
  ) {
    if (typeof workspace !== "string" || workspace === "")
      throw new VfsErrnoError(Errno.EINVAL, "A workspace id is required to join its presence")
    this.id = host.newId()
    this.liveness = leaderLockName(workspace)
    this.views = {
      workspace,
      revision: host.revision,
      locks: host.locks,
      channel: (name, receive) => host.channel(name, receive),
      newId: () => host.newId(),
    }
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
    return this.leadership?.tenure.lease
  }

  get view(): RuntimeView | undefined {
    if (this.current.role !== PresenceRole.Follower) return undefined
    return this.followed?.view.view
  }

  leave(): Promise<void> {
    return this.end(undefined)
  }

  private receive(data: unknown): void {
    const message = decodePresenceMessage(data, this.host.revision)
    if (!message) return
    if (message.kind === PresenceMessageKind.Probe) {
      this.answer()
      return
    }
    if (message.kind === PresenceMessageKind.Ready) {
      this.viewReady(message.leaderId, message.viewerId)
      return
    }
    if (message.kind === PresenceMessageKind.Unseen) {
      if (message.leaderId === this.id) void this.unseen()
      return
    }
    if (message.leaderId === this.id) return
    if (message.kind === PresenceMessageKind.Storage)
      this.verdict(message.leaderId, message.verdict)
    else this.heard(message)
  }

  /**
   * A leader whose runtime holds storage and who holds the liveness lock says `here`. So does one
   * whose storage is gone until its runtime is disposed, since no page may lead before then.
   */
  private answer(): void {
    const leadership = this.leadership
    if (leadership && this.leads()) this.announce(leadership)
    else if (this.losing) this.sayHere(this.losing)
  }

  private leads(): boolean {
    const leadership = this.leadership
    return leadership !== undefined && holdsStorage(leadership) && leadership.liveness.holds
  }

  /**
   * A follower's locks do not show this page's: check whose storage is gone. Intact storage is said
   * to be held; storage that is gone ends the runtime, which says so on its way. A check that
   * cannot tell says nothing, and the follower asks again.
   */
  private async unseen(): Promise<void> {
    if (this.losing) {
      this.say(StorageVerdict.Lost)
      return
    }
    if (this.isParked || (!this.leadership && this.retirements.size === 0)) {
      this.say(StorageVerdict.Released)
      return
    }
    if ((await this.host.lifecycle.checkStorage()) && this.leads()) this.say(StorageVerdict.Held)
  }

  private say(verdict: StorageVerdict): void {
    this.channel.post({
      kind: PresenceMessageKind.Storage,
      rev: this.host.revision,
      leaderId: this.id,
      verdict,
    })
  }

  /**
   * A follower's leader said what became of its storage. A leader that hears another page let go
   * checks its own: if that page was from before a clear, the new files went with its handles.
   */
  private verdict(leaderId: string, verdict: StorageVerdict): void {
    if (this.isParked) {
      if (verdict === StorageVerdict.Held) void this.parkedUnderLeader()
      return
    }
    if (this.leadership) {
      if (verdict === StorageVerdict.Released) void this.host.lifecycle.checkStorage()
      return
    }
    const { current } = this
    if (current.role === PresenceRole.Follower && current.leaderId === leaderId)
      this.watch?.verdict(verdict)
  }

  /**
   * Another page leads while this one does, so their locks do not show each other and one of them
   * holds storage that was cleared. Check this page's, and if it is its own, have the other check.
   */
  private async rivalled(leaderId: string): Promise<void> {
    if ((await this.host.lifecycle.checkStorage()) && this.leads()) this.sayUnseen(leaderId)
  }

  private get isParked(): boolean {
    return this.leadership?.storage === LeaderStorage.Parked
  }

  /**
   * A page leads while this one is parked. A leader that replaced it shares its locks, and the
   * reattach finds the volume superseded. One whose lock does not show was opened after the site's
   * data was cleared, or before: have it check its storage to tell which.
   */
  private async replacedWhileParked(leaderId: string): Promise<void> {
    if ((await this.leaderHidden()) && this.isParked) this.sayUnseen(leaderId)
  }

  /**
   * The leader's storage is its own, so if its lock still does not show, this page is the one from
   * before the clear. Its reattach would wait for files that the leader keeps open.
   */
  private async parkedUnderLeader(): Promise<void> {
    if ((await this.leaderHidden()) && this.isParked) this.endOutdated()
  }

  /** Whether the liveness lock is free here although a leader just spoke. */
  private leaderHidden(): Promise<boolean> {
    return lockFree(this.host.locks, this.liveness, "shared").catch(() => false)
  }

  private endOutdated(): void {
    this.host.lifecycle.outdate()
    void this.end(outdated())
  }

  private sayUnseen(leaderId: string): void {
    this.channel.post({ kind: PresenceMessageKind.Unseen, rev: this.host.revision, leaderId })
  }

  /** A follower's view of this page's runtime listens: serve it while storage is held. */
  private viewReady(leaderId: string, viewerId: string): void {
    const leadership = this.leadership
    if (leaderId !== this.id || !leadership || !holdsStorage(leadership)) return
    leadership.tenure.views.ready(viewerId)
  }

  /** A joining or starting page follows; a follower moves to the leader it heard. */
  private heard(message: HereMessage): void {
    const { role } = this.current
    if (role === PresenceRole.Follower) {
      const { leaderId } = this.current
      this.follow(message)
      if (leaderId === message.leaderId) this.watch?.heard()
      else if (!this.watch?.sees) this.watchLeader()
      return
    }
    if (this.isParked) {
      if (this.host.lifecycle.visible) void this.replacedWhileParked(message.leaderId)
      return
    }
    if (this.leadership) {
      void this.rivalled(message.leaderId)
      return
    }
    if (role !== PresenceRole.Joining && role !== PresenceRole.Starting) return
    clearTimeout(this.probe)
    this.probe = undefined
    this.abortStart(ANOTHER_LEADER)
    this.follow(message)
    this.watchLeader()
  }

  private follow(message: HereMessage): void {
    const next: PresenceState = {
      role: PresenceRole.Follower,
      leaderId: message.leaderId,
      wait: followerWait(message, this.host.revision),
    }
    const { current } = this
    const same =
      current.role === next.role && current.leaderId === next.leaderId && current.wait === next.wait
    // The view exists before the app hears it follows, so `onChange` can read it.
    this.viewLeader(message)
    if (!same) this.update(next)
  }

  /**
   * Keep one view per leader of this revision, and attach it once that leader is ready, its lock
   * shows and the page is visible. A `here` the attachment has not been answered for says `ready`
   * again.
   */
  private viewLeader(message: HereMessage): void {
    if (this.followed?.leaderId !== message.leaderId) this.unfollow()
    if (message.rev !== this.host.revision) return
    const { leaderId } = message
    this.followed ??= {
      leaderId,
      view: new LazyFollowerView(this.views, (viewerId) => this.announceView(leaderId, viewerId)),
      ready: false,
    }
    this.followed.ready = message.phase === LeaderPhase.Ready
    this.attachView()
  }

  /** A leader whose lock this page cannot see cannot see this page's either, and serves it nothing. */
  private attachView(): void {
    if (this.followed?.ready && this.watch?.sees && this.host.lifecycle.visible)
      this.followed.view.attach()
  }

  private announceView(leaderId: string, viewerId: string): void {
    if (this.followed?.leaderId !== leaderId) return
    this.channel.post({
      kind: PresenceMessageKind.Ready,
      rev: this.host.revision,
      leaderId,
      viewerId,
    })
  }

  /** Stop viewing the leader this page followed. */
  private unfollow(): void {
    this.followed?.view.dispose()
    this.followed = undefined
  }

  private watchLeader(): void {
    this.watch?.stop()
    this.watch = new LeaderWatch(this.host.locks, this.liveness, this.host.suspendedLeaderMs, {
      seen: () => this.attachView(),
      ask: () => this.ask(),
      gone: () => this.join(),
      outdated: () => this.endOutdated(),
      failed: (error) => void this.end(error),
    })
  }

  /** Ask the followed leader whether it is there, whatever its revision, and about its storage. */
  private ask(): void {
    const { leaderId } = this.current
    if (leaderId === undefined) return
    this.sayProbe()
    this.sayUnseen(leaderId)
  }

  private sayProbe(): void {
    this.channel.post({ kind: PresenceMessageKind.Probe, rev: this.host.revision })
  }

  private join(): void {
    if (this.current.role === PresenceRole.Ended) return
    if (this.host.lifecycle.outdated) {
      void this.end(outdated())
      return
    }
    this.watch = undefined
    clearTimeout(this.probe)
    const probe = setTimeout(() => this.silence(), this.host.probeWindowMs)
    this.probe = probe
    this.sayProbe()
    void this.startIfFree(probe)
    if (this.current.role !== PresenceRole.Joining) this.update({ role: PresenceRole.Joining })
  }

  /** End `probe`'s window if no page holds the workspace, unless something else ended it first. */
  private async startIfFree(probe: ReturnType<typeof setTimeout>): Promise<void> {
    const free = await nobodyRuns(this.host.locks, this.workspace)
    if (free && this.probe === probe) this.silence()
  }

  /** No page leads: a visible page starts; a hidden one waits until shown. */
  private silence(): void {
    clearTimeout(this.probe)
    this.probe = undefined
    if (this.current.role !== PresenceRole.Joining) return
    if (this.host.lifecycle.visible) this.start()
  }

  /**
   * Shown again: a leader says `here`, since a frozen page may have missed probes; joining asks,
   * and so does a parked page, which may have missed the leader that replaced it.
   * A follower's view detaches while hidden and attaches on the leader's next `here`.
   */
  private visibility(visible: boolean): void {
    if (!visible) {
      this.followed?.view.detach()
      return
    }
    this.attachView()
    if (this.current.role === PresenceRole.Leader) this.answer()
    else if (this.isParked) this.sayProbe()
    else if (this.current.role === PresenceRole.Joining && !this.probe) this.join()
  }

  private start(): void {
    const attempt: StartAttempt = {
      abort: new AbortController(),
      abandoned: false,
      suspended: undefined,
      leadership: undefined,
    }
    this.attempt = attempt
    this.update({ role: PresenceRole.Starting })
    this.starts = this.starts.then(() => this.run(attempt))
  }

  /** Run one start once the one before it settled, unless the page hid meanwhile. */
  private async run(attempt: StartAttempt): Promise<void> {
    if (attempt !== this.attempt) return
    if (!this.host.lifecycle.visible) {
      this.finishStart(attempt)
      this.join()
      return
    }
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
    await this.started(attempt, runtime)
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
    if (stage === RuntimeStartupStage.LockAcquired && !attempt.leadership) this.lead(attempt)
  }

  private suspendedLeader(attempt: StartAttempt): void {
    if (attempt !== this.attempt || attempt.leadership) return
    this.update({ role: PresenceRole.Starting, wait: PresenceWait.SuspendedLeader })
  }

  private finishStart(attempt: StartAttempt): void {
    clearTimeout(attempt.suspended)
    if (this.attempt === attempt) this.attempt = undefined
  }

  private abortStart(reason: string): void {
    const attempt = this.attempt
    if (!attempt) return
    this.finishStart(attempt)
    attempt.abort.abort(new VfsErrnoError(Errno.ECANCELED, reason))
  }

  /**
   * The start failed. One the page lifecycle abandoned because the page hid joins again; any other
   * ends presence with its error. A start presence aborted itself was already accounted for.
   */
  private async startFailed(attempt: StartAttempt, error: unknown): Promise<void> {
    const leadership = attempt.leadership
    leadership?.started.resolve(undefined)
    if (attempt !== this.attempt) return
    this.finishStart(attempt)
    if (leadership) {
      if (this.leadership === leadership) this.leadership = undefined
      await this.retire(leadership, error)
    }
    if (attempt.abandoned) this.join()
    else void this.end(startError(error, leadership?.loss))
  }

  /** The start answered with its runtime. */
  private async started(attempt: StartAttempt, runtime: LeaderRuntime): Promise<void> {
    if (!attempt.leadership && attempt !== this.attempt) {
      // Aborted before it held storage: nothing else owns this runtime, and `leave()` waits on
      // the start chain, so the chain waits for this disposal.
      await runtime.dispose().catch(ignore)
      return
    }
    const leadership = attempt.leadership ?? this.lead(attempt)
    leadership.runtime = runtime
    leadership.started.resolve(runtime)
    // A leadership already over is being retired, and its retirement disposes this runtime.
    if (leadership.over) return
    this.finishStart(attempt)
    leadership.phase = LeaderPhase.Ready
    if (leadership.storage === LeaderStorage.Ended) void this.storageEnded(leadership)
    else this.answer()
  }

  /** This page's runtime holds the workspace's storage: lead. */
  private lead(attempt: StartAttempt): Leadership {
    clearTimeout(attempt.suspended)
    const leadership: Leadership = {
      runtime: undefined,
      started: Promise.withResolvers<LeaderRuntime | undefined>(),
      phase: LeaderPhase.Starting,
      storage: LeaderStorage.Held,
      loss: undefined,
      liveness: new LeaderLiveness(this.host.locks, this.liveness, this.host.livenessRetryMs, {
        granted: () => this.livenessGranted(leadership),
        failed: (error) => void this.lose(leadership, error),
      }),
      tenure: this.tenure(),
      over: false,
      retired: undefined,
    }
    attempt.leadership = leadership
    this.leadership = leadership
    leadership.liveness.take()
    return leadership
  }

  /** A new lease, serving nothing until the app calls `serve` on it. */
  private tenure(): Tenure {
    const abort = new AbortController()
    const views = new LazyLeaderViews(this.views)
    const lease: LeaderLease = Object.freeze({
      signal: abort.signal,
      serve: (grants: GrantFollower) => views.serve(grants),
      publish: (state: JsonValue) => views.publish(state),
    })
    return { abort, views, lease }
  }

  private livenessGranted(leadership: Leadership): void {
    if (holdsStorage(leadership)) this.announce(leadership)
  }

  private announce(leadership: Leadership): void {
    this.sayHere(leadership)
    if (this.current.role === PresenceRole.Leader) return
    this.update({ role: PresenceRole.Leader, leaderId: this.id })
  }

  private sayHere(leadership: Leadership): void {
    this.channel.post({
      kind: PresenceMessageKind.Here,
      rev: this.host.revision,
      leaderId: this.id,
      phase: leadership.phase,
    })
  }

  private storage(change: StorageChange, loss: OwnerLoss | undefined): void {
    if (change === StorageChange.Abandoned) {
      if (this.attempt) this.attempt.abandoned = true
      return
    }
    const leadership = this.leadership
    if (!leadership || leadership.over) return
    if (change === StorageChange.Parked) this.parked(leadership)
    else if (change === StorageChange.Resumed) this.resumed(leadership)
    else this.storageGone(leadership, loss)
  }

  /** Storage first, then the liveness lock: a visible follower may now start. */
  private parked(leadership: Leadership): void {
    if (leadership.storage !== LeaderStorage.Held) return
    leadership.storage = LeaderStorage.Parked
    endTenure(
      leadership.tenure,
      ViewRevokeReason.Parked,
      new VfsErrnoError(Errno.ECANCELED, PARKED),
    )
    leadership.liveness.release()
    this.say(StorageVerdict.Released)
    this.update({ role: PresenceRole.Parked, leaderId: this.id })
  }

  /**
   * Reattached in place: storage first, then the liveness lock, then `here`. Storage this page
   * never let go of, as after a cancelled park, says `here` again for pages that missed it.
   */
  private resumed(leadership: Leadership): void {
    if (leadership.storage === LeaderStorage.Held) {
      this.answer()
      return
    }
    if (leadership.storage !== LeaderStorage.Parked) return
    leadership.storage = LeaderStorage.Held
    leadership.tenure = this.tenure()
    leadership.liveness.take()
  }

  /** The runtime's storage is gone. Before the start answers, its answer decides what follows. */
  private storageGone(leadership: Leadership, loss: OwnerLoss | undefined): void {
    leadership.storage = LeaderStorage.Ended
    leadership.loss = loss
    if (loss?.reason === OwnerLossReason.StorageLost) {
      this.losing = leadership
      this.say(StorageVerdict.Lost)
    }
    if (leadership.runtime) void this.storageEnded(leadership)
  }

  /**
   * The runtime lost its storage, or the app disposed it. A loss to another owner retires it and
   * joins again; any other, or an app's own disposal, ends presence.
   */
  private async storageEnded(leadership: Leadership): Promise<void> {
    const { loss } = leadership
    if (loss?.reason !== OwnerLossReason.Superseded) {
      await this.end(loss && lossError(loss))
      return
    }
    if (this.leadership === leadership) this.leadership = undefined
    await this.retire(
      leadership,
      new VfsErrnoError(Errno.ECANCELED, STORAGE_ENDED),
      ViewRevokeReason.Superseded,
    )
    this.join()
  }

  private async lose(leadership: Leadership, error: unknown): Promise<void> {
    if (this.leadership === leadership) await this.end(error)
    else await this.retire(leadership, error)
  }

  /**
   * End `leadership` once: its lease aborts, its liveness request stops, its runtime is disposed
   * (awaiting a start still under way), and only then does its liveness lock go and the page say
   * that its storage is released. A runtime whose disposal failed may still hold handles, so
   * nothing is said then.
   */
  private retire(
    leadership: Leadership,
    reason: unknown,
    revoke: ViewRevokeReason = ViewRevokeReason.Shutdown,
  ): Promise<void> {
    if (leadership.retired) return leadership.retired
    leadership.over = true
    const retired = Promise.resolve().then(async () => {
      endTenure(leadership.tenure, revoke, reason)
      const runtime = leadership.runtime ?? (await leadership.started.promise)
      const disposed = await (runtime?.dispose() ?? Promise.resolve()).then(
        () => true,
        () => false,
      )
      leadership.liveness.release()
      if (this.losing === leadership) this.losing = undefined
      if (disposed) this.say(StorageVerdict.Released)
    })
    leadership.retired = retired
    this.retirements.add(retired)
    void retired.finally(() => this.retirements.delete(retired))
    return retired
  }

  /** Stop taking part, once: every caller waits for the same teardown. */
  private end(error: unknown): Promise<void> {
    if (this.ending) return this.ending
    const ending = Promise.withResolvers<void>()
    this.ending = ending.promise
    this.shutdown(error).then(ending.resolve, ending.reject)
    return ending.promise
  }

  /** Abort a start, retire leadership, and let every lock, request and the channel go. */
  private async shutdown(error: unknown): Promise<void> {
    clearTimeout(this.probe)
    this.probe = undefined
    this.abortStart(LEFT)
    this.watch?.stop(new VfsErrnoError(Errno.ECANCELED, LEFT))
    this.watch = undefined
    this.unfollow()
    this.stopObserving()
    const leadership = this.leadership
    this.leadership = undefined
    if (leadership) void this.retire(leadership, error ?? new VfsErrnoError(Errno.ECANCELED, LEFT))
    this.update(
      error === undefined
        ? { role: PresenceRole.Ended }
        : { role: PresenceRole.Ended, error: asError(error) },
    )
    await this.starts
    while (this.retirements.size > 0) await Promise.all(Array.from(this.retirements))
    this.channel.close()
  }

  private update(next: PresenceState): void {
    if (next.role !== PresenceRole.Follower) this.unfollow()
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

/** End a tenure: its follower views are revoked first, then its signal aborts. */
function endTenure(tenure: Tenure, revoke: ViewRevokeReason, reason: unknown): void {
  tenure.views.end(revoke, asError(reason).message)
  tenure.abort.abort(reason)
}

function followerWait(message: HereMessage, revision: number): PresenceWait | undefined {
  if (message.rev !== revision) return PresenceWait.OtherVersion
  if (message.phase === LeaderPhase.Starting) return PresenceWait.Leader
  return undefined
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function ignore(): void {}
