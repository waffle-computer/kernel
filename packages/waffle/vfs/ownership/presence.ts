/**
 * Workspace presence: which page of the origin runs a workspace's runtime. The leader is the page
 * whose runtime holds the workspace's storage; it alone announces itself. Every other page follows
 * it and waits on its liveness lock, and only a visible page with no live leader starts a runtime.
 * See docs/storage.md and ADR 013.
 */
import { BroadcastChannelConstructor } from "../../proc/intrinsics/channels.js"
import { runtimeAvailability, RuntimeAvailabilityState } from "../../core/control/page-owner.js"
import { requireWebLocks } from "../diskfs/storage-availability.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { RuntimeStartupObserver } from "../runtime-bridge.js"
import { OwnerLossReason, type OwnerLoss } from "../runtime-error.js"
import { VfsOwnerLostError } from "../shared/owner-lost.js"
import { RuntimeStartupStage } from "../shared/startup-stage.js"
import {
  holdLock,
  isAbortError,
  LeaderLiveness,
  LIVENESS_RETRY_MS,
  lockFree,
  nobodyRuns,
} from "./leader-liveness.js"
import { ledBefore, rememberLed } from "./led-marker.js"
import type { JsonValue, RuntimeView } from "../public/types.js"
import { pageLifecycle, StorageChange, type PageLifecycle } from "./page-lifecycle.js"
import {
  decodePresenceMessage,
  LeaderPhase,
  leaderLockName,
  PRESENCE_REVISION,
  PresenceMessageKind,
  presenceChannelName,
  type HereMessage,
  type IntactMessage,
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
  /**
   * Joining: a page that was open when the site's data was cleared still holds the workspace's
   * files, which go when that page closes them. Ask the user to close the site's other tabs. This
   * page starts once that page has been silent for 5 seconds.
   */
  OldPage: "old-page",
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
    "visible" | "observe" | "checkStorage" | "stopped" | "outdated" | "outdate"
  >
  /** Whether a page led the workspace since the site's data was last cleared. */
  ledBefore(workspace: string): boolean
  /** Remember that this page led the workspace. */
  rememberLed(workspace: string): void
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
   * How long a joining page listens for a page whose locks it cannot see, where none is known to
   * have led the workspace since the site's data was last cleared.
   */
  readonly quietWindowMs: number
  /**
   * How long another page may stay silent before this one counts it as suspended or gone: a page
   * that holds storage while starting, or a page from before a clear that held the files.
   */
  readonly suspendedLeaderMs: number
  /** First wait before asking again for a liveness lock the browser refused. */
  readonly livenessRetryMs: number
}

const PROBE_WINDOW_MS = 250
/**
 * A live page answers a message once its current task ends: measured in Chromium 159 and WebKit
 * 27.2 one task late, and in Firefox 159 two. One second hears pages whose tasks stay under half a
 * second in every engine, and costs only the first start after a clear or on a new workspace.
 */
const QUIET_WINDOW_MS = 1_000
const SUSPENDED_LEADER_MS = 5_000

/** The page's own locks, channels, lifecycle and the protocol's windows. */
export function pagePresenceHost(): PresenceHost {
  return {
    locks: requireWebLocks("Web Locks API is required for workspace presence"),
    lifecycle: pageLifecycle(),
    ledBefore,
    rememberLed,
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
    quietWindowMs: QUIET_WINDOW_MS,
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
  /** Once the callback runs, its filesystem handles hiding and abandonment. */
  launched: boolean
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

const HIDDEN = "The page hid before its runtime could start"
const LEFT = "This page left the workspace's presence"
const ANOTHER_LEADER = "Another page leads the workspace"
const OLD_PAGE = "A page from before the site's data was cleared still holds the workspace's files"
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

/** One wait of a joining page for an answer, and what tells it from a later one. */
interface Discovery {
  /** When the probe went out: every window counts from it. */
  readonly since: number
  timer: ReturnType<typeof setTimeout> | undefined
}

/** A probe a page sends itself, and the channel it sent it on. */
interface LastProbe {
  readonly probeId: string
  readonly channel: PresenceChannel
}

/** What a returning parked page asked last. Only an answer that names this probe counts. */
interface Question {
  readonly probeId: string
  /** The question before was answered too, and the lock that leader should hold was free. */
  readonly doubted: boolean
}

/**
 * One page's part in a workspace's presence, as a state machine over `PresenceRole`.
 *
 * Joining probes and asks the browser whether the workspace or leader liveness lock is held. If
 * one is, the page waits a short window for `here`. If neither is and a page led the workspace
 * since the site's data was last cleared, nobody runs it and the page starts at once. If none is
 * known to have led it, the page listens for a longer quiet window first: Chromium gives pages opened after the site's data was cleared other
 * locks and an empty storage, and a page from before the clear that still holds the old files
 * would delete everything the new one writes once those files close. A visible page that heard
 * nothing then starts its runtime; a hidden one waits until shown. The workspace lock decides who
 * owns storage.
 *
 * A `here` whose liveness lock shows makes a joining or starting page a follower, aborting its
 * start, and the follower waits on that lock. A `here` whose lock does not show is from a page of
 * the other half of a cleared site: the hearer ignores it if a page led the workspace since the
 * clear, and otherwise waits until that page has been silent for `suspendedLeaderMs`. A page says `here`
 * while its runtime holds storage, and goes on saying it, as `ending`, until the Workers of a
 * runtime that ended are proven stopped. A leader asked by a probe checks its storage, and one
 * whose storage is gone says `lost`: every page that was open when a check began that found the
 * storage intact is from before the clear. A page that launched a runtime ends if it heard any
 * `intact` of that leader, since that runtime may hold or get the locks from before the clear.
 *
 * A starting page leads from the moment its runtime holds the workspace lock. Parking lets the
 * liveness lock go after storage, and a reattach in place takes it back before announcing. A
 * `superseded` page joins again. `storage-lost` ends presence for the whole document: its locks
 * may no longer be the origin's, so only a reload leads or follows again. `leave()` settles once
 * every runtime is disposed and every lock request is gone.
 */
export class PagePresence implements WorkspacePresence {
  onChange: ((state: PresenceState) => void) | undefined
  private current: PresenceState = { role: PresenceRole.Joining }
  private readonly id: string
  private readonly liveness: string
  private readonly channel: PresenceChannel
  private channelClosed = false
  private readonly stopObserving: () => void
  /** The wait of the probe this page sent last, until it ends. */
  private probe: Discovery | undefined
  /** Asks a page from before a clear again, then gives up on it once it went silent. */
  private oldPage: ReturnType<typeof setTimeout> | undefined
  /** The probe this page sent itself, to read every answer before it starts. */
  private lastProbe: LastProbe | undefined
  private attempt: StartAttempt | undefined
  /** The last start, settled once its runtime is ready or disposed. */
  private starts: Promise<void> = Promise.resolve()
  private leadership: Leadership | undefined
  /** Leaderships being retired: `leave()` waits for all of them. */
  private readonly retirements = new Set<Promise<void>>()
  /** Leaderships whose runtime may still hold the workspace's files: this page says `ending`. */
  private readonly closing = new Set<Leadership>()
  /** The storage checks this page has announced. */
  private checks = 0
  /** The first check each leader announced to this page, which was open before that one began. */
  private readonly firstChecks = new Map<string, number>()
  /** Every leader this page heard say `intact`, in a check from any time. */
  private readonly intactLeaders = new Set<string>()
  /** The last non-ending `here` heard: whom to follow, and whether that leader is ready. */
  private latestHere: HereMessage | undefined
  /** The leaders among them whose storage was intact while this page was open. */
  private readonly witnessedLeaders = new Set<string>()
  /** This page launched a start, whatever became of it. */
  private hasLaunched = false
  /** What this page asked since it was shown while parked. */
  private question: Question | undefined
  /** Aborts the follower's wait on the liveness lock. */
  private following: AbortController | undefined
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
      if (this.lastProbe && message.probeId === this.lastProbe.probeId) {
        void this.answersRead(this.lastProbe)
        return
      }
      this.answer(message.probeId)
      return
    }
    if (message.kind === PresenceMessageKind.Ready) {
      this.viewReady(message.leaderId, message.viewerId)
      return
    }
    if (message.leaderId === this.id) return
    if (message.kind === PresenceMessageKind.Intact) this.intact(message)
    else if (message.kind === PresenceMessageKind.Lost) this.lost(message.leaderId)
    else this.heard(message)
  }

  /**
   * A leader whose runtime holds storage and who holds the liveness lock says `here`. A page whose
   * runtime ended says `here` as `ending` until its Workers are proven stopped, also while the
   * app's start has yet to answer with that runtime.
   */
  private answer(probeId?: string): void {
    const leadership = this.leadership
    if (leadership && this.leads()) this.announce(leadership, probeId)
    else if (this.closing.size > 0 || leadership?.storage === LeaderStorage.Ended)
      this.sayHere(LeaderPhase.Ending, probeId)
  }

  private leads(): boolean {
    const leadership = this.leadership
    return leadership !== undefined && holdsStorage(leadership) && leadership.liveness.holds
  }

  /**
   * A leader's storage was intact when it looked. That was surely while this page was open if the
   * page had heard of that check, or of an earlier one, before. The answer to an older one may have
   * waited in a busy leader while the site's data was cleared and this page was opened.
   */
  private intact({ leaderId, check }: IntactMessage): void {
    this.intactLeaders.add(leaderId)
    const first = this.firstChecks.get(leaderId)
    if (first !== undefined && first <= check) this.witnessedLeaders.add(leaderId)
  }

  /**
   * A page's storage is gone. If this page was open while that storage was intact, it is from before
   * the clear too, even if its presence already ended, so that nothing in this document joins
   * again. A page opened since the clear waits for that page's locks to go and starts.
   *
   * A page that launched a start takes no chance on an `intact` it cannot place. Workers it started
   * before a clear that split the locks would get the freed storage lock and lead beside a new page.
   * One that launched nothing yet gets Workers from after the clear, which cannot do that.
   */
  private lost(leaderId: string): void {
    const outdating = this.hasLaunched ? this.intactLeaders : this.witnessedLeaders
    if (outdating.has(leaderId)) this.endOutdated()
  }

  private endOutdated(): void {
    this.host.lifecycle.outdate()
    void this.end(outdated())
  }

  /** A follower's view of this page's runtime listens: serve it while storage is held. */
  private viewReady(leaderId: string, viewerId: string): void {
    const leadership = this.leadership
    if (leaderId !== this.id || !leadership || !holdsStorage(leadership)) return
    leadership.tenure.views.ready(viewerId)
  }

  /** Another page says it leads, or that its runtime ended and its files may still be open. */
  private heard(message: HereMessage): void {
    if (message.phase !== LeaderPhase.Ending) this.latestHere = message
    if (message.check !== undefined && !this.firstChecks.has(message.leaderId))
      this.firstChecks.set(message.leaderId, message.check)
    const { role } = this.current
    if (role === PresenceRole.Follower) {
      // Its own leader, or one that took over while this page's request for the lock was queued.
      if (message.phase !== LeaderPhase.Ending) this.follow(message)
      return
    }
    if (this.isParked) {
      void this.parkedHeard(message)
      return
    }
    if (this.leadership) return
    if (role === PresenceRole.Joining || role === PresenceRole.Starting)
      void this.joiningHeard(message)
  }

  /** Whether the liveness lock is free in this page's locks, although a leader just spoke. */
  private leaderHidden(): Promise<boolean> {
    return lockFree(this.host.locks, this.liveness, "shared").catch(() => false)
  }

  /** Whether this page still joins or starts, with no runtime of its own holding storage. */
  private get seeking(): boolean {
    const { role } = this.current
    return !this.leadership && (role === PresenceRole.Joining || role === PresenceRole.Starting)
  }

  /**
   * A joining or starting page follows a leader whose lock shows; a page whose runtime ended is
   * not followed, and the workspace lock decides. A page whose lock does not show is from the
   * other half of a cleared site. If a page led the workspace since the clear, this page's own
   * start decides. If none did, that page may still hold the old files, and this page waits for it
   * to go.
   *
   * Leaders go on talking while the lock is looked up, so lookups overlap. Only the last non-ending
   * announcement counts, in whatever order they end. It cannot find this page a follower already:
   * no earlier announcement may do that, and a follower hears later ones without a lookup.
   */
  private async joiningHeard(message: HereMessage): Promise<void> {
    if (await this.leaderHidden()) {
      if (this.seeking && !this.host.ledBefore(this.workspace)) this.heardOldPage()
      return
    }
    if (this.seeking && message === this.latestHere) this.yieldTo(message)
  }

  private yieldTo(message: HereMessage): void {
    this.stopListening()
    this.abortStart(ANOTHER_LEADER)
    if (this.ending) return
    // Watch before the app hears it follows: a `leave()` in its `onChange` ends the watch.
    this.watchLeader()
    this.follow(message)
  }

  /**
   * Wait for a page from before a clear to go: ask it again a quiet window after each answer, and
   * go on as though nobody answered once it has been silent for `suspendedLeaderMs`. The rest of
   * that time starts only when the question is out, so a page that stalls never counts silence it
   * did not ask for.
   */
  private heardOldPage(): void {
    this.stopListening()
    this.abortStart(OLD_PAGE)
    if (this.ending) return
    const { quietWindowMs, suspendedLeaderMs } = this.host
    this.oldPage = setTimeout(() => {
      this.sayProbe()
      this.oldPage = setTimeout(() => this.readAnswers(), suspendedLeaderMs - quietWindowMs)
    }, quietWindowMs)
    if (this.current.wait !== PresenceWait.OldPage)
      this.update({ role: PresenceRole.Joining, wait: PresenceWait.OldPage })
  }

  /**
   * The time to hear a page from before a clear is over. Answers may still wait to be read if this
   * page was stalled, so it sends itself a last probe on the same channel, which arrives after
   * every message that came before it. The time can end twice, as when a slow lock query answers
   * after the window, and one last probe is enough.
   */
  private readAnswers(): void {
    if (this.lastProbe) return
    const probeId = this.host.newId()
    const channel = this.host.channel(presenceChannelName(this.workspace), ignore)
    this.lastProbe = { probeId, channel }
    channel.post({ kind: PresenceMessageKind.Probe, rev: this.host.revision, probeId })
  }

  /**
   * The last probe came back. An answer read just before it may still look its speaker's lock up,
   * and this page's own lookup is answered after that one. Go on if neither ended this wait.
   */
  private async answersRead(last: LastProbe): Promise<void> {
    await this.leaderHidden()
    if (this.lastProbe === last) this.silence()
  }

  /** End the probe's wait and any wait for a page from before a clear. */
  private stopListening(): void {
    clearTimeout(this.probe?.timer)
    this.probe = undefined
    clearTimeout(this.oldPage)
    this.oldPage = undefined
    this.lastProbe?.channel.close()
    this.lastProbe = undefined
  }

  /**
   * A parked page shown again asks who leads, since its reattach would wait for files that a leader
   * in the other half of a cleared site holds open. That leader answers although its lock does not
   * show. One of this half does too if it closed, parked or was suspended after it answered, so this
   * page asks again once it found the lock free. If that is answered as well and the lock still does
   * not show, this page is outdated either way: it is from before the clear, or its files go when
   * that older page closes. A page whose runtime ended holds no lock to show, so it is not heard.
   *
   * Every leader announces itself, without naming a question, once it holds the lock. It may not
   * have heard the question before, so this page starts over: both answers come from a leader that
   * held its lock throughout, and what waited while this page was stalled is no answer. A leader of
   * another version never names a question, so starting over for it would never end.
   */
  private async parkedHeard(message: HereMessage): Promise<void> {
    const { question } = this
    if (!question) return
    if (message.answers === undefined && message.rev === this.host.revision) {
      this.ask()
      return
    }
    if (message.answers !== question.probeId) return
    if (message.phase === LeaderPhase.Ending || !(await this.leaderHidden())) return
    if (this.question !== question || !this.isParked) return
    if (question.doubted) this.endOutdated()
    else this.ask(true)
  }

  /** Ask who leads, so that only an answer to this counts. */
  private ask(doubted = false): void {
    const probeId = this.host.newId()
    this.question = { probeId, doubted }
    this.sayProbe(probeId)
  }

  private get isParked(): boolean {
    return this.leadership?.storage === LeaderStorage.Parked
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
   * Keep one view per leader of this revision, and attach it once that leader is ready and the
   * page is visible. A `here` the attachment has not been answered for says `ready` again.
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
    if (this.followed.ready && this.host.lifecycle.visible) this.followed.view.attach()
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

  /** Wait for the leader liveness lock: granted, the leader page is gone or suspended. */
  private watchLeader(): void {
    this.following?.abort()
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

  private sayProbe(probeId?: string): void {
    this.channel.post({ kind: PresenceMessageKind.Probe, rev: this.host.revision, probeId })
  }

  private join(): void {
    if (this.current.role === PresenceRole.Ended) return
    if (this.host.lifecycle.outdated) {
      void this.end(outdated())
      return
    }
    this.stopListening()
    const probe: Discovery = { since: performance.now(), timer: undefined }
    this.probe = probe
    this.sayProbe()
    probe.timer = setTimeout(() => this.settle(probe), this.host.probeWindowMs)
    void this.startIfFree(probe)
    // A page already joining keeps its wait: the app may be asking the user to close other tabs.
    if (this.current.role !== PresenceRole.Joining) this.update({ role: PresenceRole.Joining })
  }

  /** End `probe`'s window early if no page holds the workspace's locks. */
  private async startIfFree(probe: Discovery): Promise<void> {
    if (await nobodyRuns(this.host.locks, this.workspace)) this.settle(probe)
  }

  /**
   * Nobody answered `probe` within its window, or nobody holds the workspace's locks. If a page led
   * the workspace since the site's data was last cleared, this page starts now. If not, it listens
   * until the quiet window from the probe has passed, since a page from before a clear holds locks
   * this page cannot see.
   */
  private settle(probe: Discovery): void {
    if (this.probe !== probe) return
    clearTimeout(probe.timer)
    if (this.host.ledBefore(this.workspace)) {
      this.silence()
      return
    }
    const left = Math.max(0, probe.since + this.host.quietWindowMs - performance.now())
    probe.timer = setTimeout(() => {
      if (this.probe === probe) this.readAnswers()
    }, left)
  }

  /** No page leads: a visible page starts; a hidden one waits until shown. */
  private silence(): void {
    this.stopListening()
    if (this.current.role !== PresenceRole.Joining) return
    if (this.host.lifecycle.visible) this.start()
  }

  /**
   * Shown again: a leader says `here` and checks its storage, since a frozen page may have missed
   * probes and a clear; joining asks, and so does a parked page, which may have missed the leader
   * that replaced it. A follower's view detaches while hidden and attaches on the leader's next
   * `here`.
   */
  private visibility(visible: boolean): void {
    if (!visible) {
      this.followed?.view.detach()
      if (this.attempt && !this.attempt.launched) this.deferStart()
      return
    }
    if (this.followed?.ready) this.followed.view.attach()
    if (this.current.role === PresenceRole.Leader) this.answer()
    else if (this.isParked) this.ask()
    else if (this.current.role === PresenceRole.Joining && !this.probe && !this.oldPage) this.join()
  }

  private start(): void {
    const attempt: StartAttempt = {
      abort: new AbortController(),
      launched: false,
      abandoned: false,
      suspended: undefined,
      leadership: undefined,
    }
    this.attempt = attempt
    this.update({ role: PresenceRole.Starting })
    this.starts = this.starts.then(() => this.run(attempt))
  }

  /** No filesystem exists to report abandonment yet. The next visibility change rejoins. */
  private deferStart(): void {
    this.abortStart(HIDDEN)
    if (!this.ending) this.update({ role: PresenceRole.Joining })
  }

  /** A wake refers only to the old owner. Check again in the turn that calls start. */
  private async run(attempt: StartAttempt): Promise<void> {
    while (attempt === this.attempt) {
      if (!this.host.lifecycle.visible) return this.deferStart()
      if (this.host.lifecycle.outdated) return this.endOutdated()
      const owner = runtimeAvailability()
      if (owner.state === RuntimeAvailabilityState.Unavailable) {
        const failure =
          owner.error instanceof Error
            ? owner.error
            : new Error("The previous runtime could not stop", { cause: owner.error })
        void this.end(failure)
        return
      }
      if (owner.state === RuntimeAvailabilityState.Held) {
        if (this.current.wait !== PresenceWait.Retirement)
          this.update({ role: PresenceRole.Starting, wait: PresenceWait.Retirement })
        await owner.changed(attempt.abort.signal).catch(ignore)
        continue
      }
      if (this.current.wait !== PresenceWait.Retirement) return this.launch(attempt)
      // An observer of the new state can leave, hide the page or claim it synchronously.
      this.update({ role: PresenceRole.Starting })
    }
  }

  private async launch(attempt: StartAttempt): Promise<void> {
    attempt.launched = true
    this.hasLaunched = true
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

  /** Runs the app's abort listeners, which may call `leave()`: check `ending` before going on. */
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
    if (leadership.storage === LeaderStorage.Ended) {
      void this.storageEnded(leadership)
      return
    }
    this.host.rememberLed(this.workspace)
    this.answer()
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

  /**
   * Say `here` at once, so that a page from after a clear hears this one in time, then check the
   * storage: it is gone if the site's data was cleared while this page did not look.
   */
  private announce(leadership: Leadership, probeId?: string): void {
    this.checks++
    this.sayHere(leadership.phase, probeId, this.checks)
    void this.confirm(leadership, this.checks)
    if (this.current.role === PresenceRole.Leader) return
    this.update({ role: PresenceRole.Leader, leaderId: this.id })
  }

  /** Say `intact` once this page read that its storage is still its own. */
  private async confirm(leadership: Leadership, check: number): Promise<void> {
    const intact = await this.host.lifecycle.checkStorage()
    if (!intact || this.leadership !== leadership || !this.leads()) return
    this.channel.post({
      kind: PresenceMessageKind.Intact,
      rev: this.host.revision,
      leaderId: this.id,
      check,
    })
  }

  private sayHere(phase: LeaderPhase, answers?: string, check?: number): void {
    this.channel.post({
      kind: PresenceMessageKind.Here,
      rev: this.host.revision,
      leaderId: this.id,
      phase,
      answers,
      check,
    })
  }

  private storage(change: StorageChange, loss: OwnerLoss | undefined): void {
    if (change === StorageChange.Abandoned) {
      if (this.attempt?.launched) this.attempt.abandoned = true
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
    if (this.ending) return
    leadership.liveness.release()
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

  /**
   * The runtime's storage is gone. Before the start answers, its answer decides what follows,
   * unless the site's storage is gone: that is said at once, for the pages that share this page's
   * locks, and presence ends, aborting the start.
   */
  private storageGone(leadership: Leadership, loss: OwnerLoss | undefined): void {
    leadership.storage = LeaderStorage.Ended
    leadership.loss = loss
    const lost = loss?.reason === OwnerLossReason.StorageLost
    if (lost) {
      this.channel.post({
        kind: PresenceMessageKind.Lost,
        rev: this.host.revision,
        leaderId: this.id,
      })
    }
    if (leadership.runtime || lost) void this.storageEnded(leadership)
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
   * (awaiting a start still under way), and only then does its liveness lock go. Until every
   * Worker that could hold the workspace's files is proven stopped, which never happens after a
   * disposal that fails, the page goes on saying `here` as `ending`.
   */
  private retire(
    leadership: Leadership,
    reason: unknown,
    revoke: ViewRevokeReason = ViewRevokeReason.Shutdown,
  ): Promise<void> {
    if (leadership.retired) return leadership.retired
    leadership.over = true
    this.closing.add(leadership)
    const retired = Promise.resolve().then(async () => {
      endTenure(leadership.tenure, revoke, reason)
      const runtime = leadership.runtime ?? (await leadership.started.promise)
      await runtime?.dispose().catch(ignore)
      leadership.liveness.release()
      void this.host.lifecycle.stopped().then(() => this.closed(leadership), ignore)
    })
    leadership.retired = retired
    this.retirements.add(retired)
    void retired.finally(() => this.retirements.delete(retired))
    return retired
  }

  /** No Worker of this page holds the workspace's files any more. */
  private closed(leadership: Leadership): void {
    this.closing.delete(leadership)
    this.closeChannel()
  }

  /** An ended page keeps its channel until it has nothing left to say. */
  private closeChannel(): void {
    if (this.current.role !== PresenceRole.Ended || this.channelClosed) return
    if (this.retirements.size > 0 || this.closing.size > 0) return
    this.channelClosed = true
    this.channel.close()
  }

  /** Stop taking part, once: every caller waits for the same teardown. */
  private end(error: unknown): Promise<void> {
    if (this.ending) return this.ending
    const ending = Promise.withResolvers<void>()
    this.ending = ending.promise
    this.shutdown(error).then(ending.resolve, ending.reject)
    return ending.promise
  }

  /**
   * Abort a start, retire leadership, and let every lock and request go. The channel goes once the
   * page has nothing left to say.
   */
  private async shutdown(error: unknown): Promise<void> {
    this.stopListening()
    this.abortStart(LEFT)
    this.following?.abort(new VfsErrnoError(Errno.ECANCELED, LEFT))
    this.following = undefined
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
    this.closeChannel()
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

/**
 * End a tenure: its follower views are revoked first, then its signal aborts. That runs the app's
 * listeners, which may call `leave()`.
 */
function endTenure(tenure: Tenure, revoke: ViewRevokeReason, reason: unknown): void {
  tenure.views.end(revoke, asError(reason).message)
  tenure.abort.abort(reason)
}

function followerWait(message: HereMessage, revision: number): PresenceWait | undefined {
  if (message.rev !== revision) return PresenceWait.OtherVersion
  if (message.phase !== LeaderPhase.Ready) return PresenceWait.Leader
  return undefined
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function ignore(): void {}
