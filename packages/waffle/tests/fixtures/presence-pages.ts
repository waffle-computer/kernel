/**
 * Several pages of one origin taking part in a workspace's presence, in one realm: the shared model
 * of an origin with its Web Locks and channels, a driven lifecycle per page, and a fake runtime whose "kernel" takes the workspace lock as a Worker would. A page can close, which
 * ends its page and Worker locks, or be suspended as WebKit suspends one: its page locks go, its
 * Worker keeps the workspace lock, and it hears nothing until it resumes.
 *
 * The site's data can be cleared while pages are open, with what Chromium does then: pages opened
 * later and Workers started later get another lock manager and an empty storage, and when a
 * runtime from before the clear closes its handles, every file written since is deleted.
 *
 * Nothing here waits on time: a test holds a page's incoming messages with `ChannelHub.hold` and
 * gates a runtime's boot, opening and disposal with promises it settles itself.
 */
import { workspaceLockName } from "../../vfs/diskfs/workspace-lock.js"
import {
  PageLifecycle,
  PageSignal,
  StorageParkPolicy,
  type StorageParkParticipant,
} from "../../vfs/ownership/page-lifecycle.js"
import {
  PresenceRole,
  PagePresence,
  type LeaderRuntime,
  type PresenceHost,
  type PresenceStartup,
  type PresenceState,
} from "../../vfs/ownership/presence.js"
import {
  LeaderPhase,
  PRESENCE_REVISION,
  PresenceMessageKind,
  presenceChannelName,
  type PresenceMessage,
} from "../../vfs/ownership/presence-protocol.js"
import { OwnerLossReason, type OwnerLoss } from "../../vfs/runtime-error.js"
import { VfsOwnerLostError } from "../../vfs/shared/owner-lost.js"
import { RuntimeStartupStage } from "../../vfs/shared/startup-stage.js"
import type { ChannelPeer } from "../../../../tools/waffle-sim/origin/channels.ts"
import type { FakeLocks } from "../../../../tools/waffle-sim/origin/locks.ts"
import { ClientFiles, Origin } from "../../../../tools/waffle-sim/origin/origin.ts"
import type { OriginTasks } from "../../../../tools/waffle-sim/origin/tasks.ts"
import { DrivenPage } from "./driven-page.js"
import { PresenceInbox } from "./presence-inbox.js"

export const WORKSPACE = "presence-ws"

export type PageLocks = Pick<LockManager, "request" | "query">

export interface PageOptions {
  readonly visible?: boolean
  readonly revision?: number
  readonly park?: StorageParkPolicy
  /** Wrap the page's lock manager, to refuse or observe its requests. */
  readonly locks?: (page: PageLocks) => PageLocks
  /** How long a joining page waits for `here` while the workspace's locks are held. */
  readonly probeWindowMs?: number
  /** How long a joining page that finds neither locks nor files listens before it starts. */
  readonly quietWindowMs?: number
  /** How long another page may stay silent before this one counts it as suspended or gone. */
  readonly suspendedLeaderMs?: number
}

/** Where a page remembers that it led the workspace, until the site's data is cleared. */
const LED_MARKER = `led:${WORKSPACE}`

export interface WorldOptions {
  readonly led?: boolean
  readonly tasks?: OriginTasks
}

/** The origin, and the pages open on it. */
export class PresenceWorld extends Origin {
  readonly pages: TestPage[] = []

  /**
   * An origin where a page led the workspace before, unless `led` says none did. Its messages and
   * lock grants run on `tasks`, or on this realm's own queues.
   */
  constructor({ led = true, tasks }: WorldOptions = {}) {
    super(tasks)
    this.led = led
  }

  /** Whether a page led the workspace since the site's data was last cleared. */
  get led(): boolean {
    return this.localStorage.getItem(LED_MARKER) !== null
  }

  set led(led: boolean) {
    if (led) this.localStorage.setItem(LED_MARKER, "")
    else this.localStorage.removeItem(LED_MARKER)
  }

  /** Every presence message posted, by page, in order. */
  get posted(): { readonly page: string; readonly message: PresenceMessage }[] {
    return this.channels.traffic
      .filter(({ channel }) => channel === presenceChannelName(WORKSPACE))
      .map(({ page, message }) => ({ page, message: message as PresenceMessage }))
  }

  open(name: string, options: PageOptions = {}): TestPage {
    const page = new TestPage(this, name, options)
    this.pages.push(page)
    return page
  }

  /** Runtimes whose files Chromium deleted because an older runtime closed its handles. */
  wiped(): FakeRuntime[] {
    return this.pages.flatMap((page) => page.runtimes).filter((runtime) => runtime.wiped)
  }

  /** Who holds the workspace lock: a page's kernel, or nobody. */
  storageHolder(): string | undefined {
    return this.locks.holder(workspaceLockName(WORKSPACE))
  }

  /** Close every page still open. */
  closeAll(): void {
    for (const page of this.pages) page.close()
  }
}

/** One page: its lifecycle, its presence, and every runtime it started. */
export class TestPage implements ChannelPeer {
  readonly inbox = new PresenceInbox()
  readonly page: DrivenPage
  readonly lifecycle: PageLifecycle
  /** The lock manager this page got when it opened. */
  readonly lockManager: FakeLocks
  readonly host: PresenceHost
  readonly presence: PagePresence
  readonly states: PresenceState[] = []
  readonly runtimes: FakeRuntime[] = []
  /** The signal each start was given, in order. */
  readonly startSignals: AbortSignal[] = []
  /** A start that fails with this error instead of opening. */
  failStart: Error | undefined
  /** The next start fails with this error once its runtime holds storage, as a mount would. */
  failOpen: Error | undefined
  /** Work a start does before its runtime asks for storage, as booting its kernel Worker is. */
  beforeStorage: Promise<void> | undefined
  /** A runtime that has the workspace lock opens its files only once this settles. */
  beforeFiles: Promise<void> | undefined
  /** Work the app's start still does after the runtime is ready. */
  afterReady: Promise<void> | undefined
  /** A parked runtime's reattach waits until this settles. */
  beforeReattach: Promise<void> | undefined
  /** A storage check waits for this before it reads the volume's identity. */
  beforeCheck: Promise<void> | undefined
  /** The page hears what a storage check read only once this settles, as a busy page does. */
  beforeCheckAnswer: Promise<void> | undefined
  /** An aborted start takes until this settles to reject. */
  slowAbort: Promise<void> | undefined
  /**
   * Disposing a runtime takes until this settles. Rejected, the disposal fails and its Workers
   * are never proven stopped: their handles stay open until the page closes.
   */
  slowDispose: Promise<void> | undefined
  /**
   * A start that reports no startup stages and ignores its signal: once this settles it answers
   * with a runtime that never opened, as an app's own start may.
   */
  silentStart: Promise<void> | undefined
  suspended = false
  closed = false
  private resumeLocks: (() => void) | undefined
  private ids = 0

  constructor(
    readonly world: PresenceWorld,
    readonly name: string,
    private readonly options: PageOptions,
  ) {
    this.lockManager = world.locks
    this.page = new DrivenPage(!(options.visible ?? true))
    this.lifecycle = new PageLifecycle(this.page)
    this.host = {
      locks: (options.locks ?? ((locks) => locks))(this.lockManager.manager(name)),
      lifecycle: this.lifecycle,
      ledBefore: () => world.led,
      rememberLed: () => void (world.led = true),
      channel: (channel, receive) => world.channels.open(this, channel, receive),
      // The page's own id is its name; each view it opens later gets a fresh one.
      newId: () => (this.ids++ === 0 ? name : `${name}-view-${this.ids}`),
      revision: options.revision ?? PRESENCE_REVISION,
      probeWindowMs: options.probeWindowMs ?? 30,
      quietWindowMs: options.quietWindowMs ?? 60,
      suspendedLeaderMs: options.suspendedLeaderMs ?? 150,
      livenessRetryMs: 2,
    }
    this.presence = new PagePresence(
      WORKSPACE,
      { start: (startup) => this.start(startup) },
      this.inbox.observe(WORKSPACE, this.host),
    )
    this.presence.onChange = (state) => this.states.push(state)
  }

  get kernel(): string {
    return `${this.name}/kernel`
  }

  get role(): PresenceState["role"] {
    return this.presence.state.role
  }

  /** The runtime this page runs now, if any. */
  get live(): FakeRuntime | undefined {
    return this.runtimes.find((runtime) => !runtime.disposed)
  }

  /** The page closes: its page and Worker locks end and it hears nothing more. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.world.channels.drop(this)
    this.lockManager.exit(this.name)
    this.lockManager.exit(this.kernel)
    for (const runtime of this.runtimes) runtime.exit()
  }

  /** WebKit suspends the page: page locks go, the Worker keeps its locks, the page hears nothing. */
  suspend(): void {
    this.suspended = true
    this.resumeLocks = this.lockManager.suspend(this.name)
  }

  resume(): void {
    this.suspended = false
    this.resumeLocks?.()
    this.resumeLocks = undefined
  }

  /** A desktop browser freezes the hidden page: it hears and says nothing, and keeps its locks. */
  freeze(): void {
    this.page.emit(PageSignal.Hidden)
    this.suspended = true
  }

  thaw(): void {
    this.suspended = false
    this.page.emit(PageSignal.Visible)
  }

  /** The `probe` messages this page posted. */
  get probes(): number {
    return this.said(PresenceMessageKind.Probe)
  }

  /** The messages of `kind` this page posted. */
  said(kind: PresenceMessageKind): number {
    return this.world.posted.filter(
      ({ page, message }) => page === this.name && message.kind === kind,
    ).length
  }

  /** Whether this page said `here` after the first `skip` messages the origin posted. */
  announcedSince(skip: number): boolean {
    return this.world.posted
      .slice(skip)
      .some(({ page, message }) => page === this.name && message.kind === PresenceMessageKind.Here)
  }

  private async start(startup: PresenceStartup): Promise<LeaderRuntime> {
    this.startSignals.push(startup.signal)
    if (this.failStart) throw this.failStart
    const runtime = new FakeRuntime(this, this.options.park ?? StorageParkPolicy.Never)
    this.runtimes.push(runtime)
    if (this.silentStart) {
      await this.silentStart
      return runtime
    }
    try {
      await this.beforeStorage
      await runtime.open(startup)
      await this.afterReady
    } catch (error) {
      await runtime.dispose()
      throw error
    }
    return runtime
  }
}

/**
 * A runtime whose kernel holds the workspace lock from a Worker of its page, and which takes part
 * in the page lifecycle as a persistent filesystem does: park releases the lock, reattach takes it
 * back only if it is free, and anything else is a loss to another owner.
 */
export class FakeRuntime implements LeaderRuntime {
  disposed = false
  /** The origin's lock manager when this runtime's Workers started. */
  private readonly locks: FakeLocks
  /** The site's files, as this runtime found them when its I/O Worker opened them. */
  private files: ClientFiles
  /** Settles once this runtime's Workers are gone, and with them its handles. */
  private readonly stop = Promise.withResolvers<void>()
  private release: (() => void) | undefined
  private opening = true
  private readonly abandoned = new AbortController()
  private readonly leave: (loss?: OwnerLoss) => void

  constructor(
    private readonly page: TestPage,
    policy: StorageParkPolicy,
  ) {
    const participant: StorageParkParticipant = {
      policy,
      starting: () => this.opening,
      abandonStart: (reason) => this.abandoned.abort(reason),
      park: async () => this.park(),
      reattach: async () => this.reattach(),
      checkpoint: async () => {},
      check: async () => this.check(),
      stopped: this.stop.promise,
    }
    this.locks = page.world.locks
    this.files = new ClientFiles(page.world)
    this.leave = page.lifecycle.watch(participant)
  }

  /** An older runtime closed its handles after a clear: this one's files are gone. */
  get wiped(): boolean {
    return this.files.deleted
  }

  /** The runtime's kernel holds the workspace lock. */
  get holdsStorage(): boolean {
    return this.release !== undefined
  }

  async open({ signal, onStartupStage }: PresenceStartup): Promise<void> {
    onStartupStage(RuntimeStartupStage.Opening)
    // The page cannot see the lifetime locks of Workers that got another lock manager.
    if (this.locks !== this.page.lockManager)
      throw new VfsOwnerLostError("VFS Kernel Worker exited")
    const abort = AbortSignal.any([signal, this.abandoned.signal])
    const free = await this.lock({ ifAvailable: true })
    if (!free) {
      onStartupStage(RuntimeStartupStage.LockWaiting)
      await this.lock({ signal: abort }).catch(async (error: unknown) => {
        await this.page.slowAbort
        throw error
      })
    }
    if (abort.aborted) throw abort.reason
    this.assertLockCurrent()
    onStartupStage(RuntimeStartupStage.LockAcquired)
    await this.page.beforeFiles
    if (abort.aborted) throw abort.reason
    this.assertLockCurrent()
    this.files = new ClientFiles(this.page.world)
    this.files.hold()
    const failure = this.page.failOpen
    this.page.failOpen = undefined
    if (failure) throw failure
    this.opening = false
    onStartupStage(RuntimeStartupStage.Ready)
  }

  /**
   * A kernel refuses a lock from before a clear that split the locks: once when it gets the lock,
   * before its page leads, and once more in the I/O Worker that opens the files.
   */
  private assertLockCurrent(): void {
    if (this.locks === this.page.world.locks) return
    const message = "The site's data was cleared since this page first used its storage"
    this.lose({ reason: OwnerLossReason.StorageLost, message })
    throw new VfsOwnerLostError(message)
  }

  /** A filesystem leaves the page lifecycle as its shutdown begins, and stops its Workers after. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.opening = false
    this.leave()
    await this.page.slowDispose
    this.files.close()
    this.unlock()
    this.stop.resolve()
  }

  /** The page is gone, and this runtime's Workers with it. */
  exit(): void {
    this.locks.exit(this.page.kernel)
    this.files.close()
    this.stop.resolve()
  }

  /** Read whether the storage is still this runtime's own; gone, the runtime loses it. */
  private async check(): Promise<void> {
    if (this.page.beforeCheck) await this.page.beforeCheck
    if (!this.files.open || this.files.current) return this.page.beforeCheckAnswer
    this.lose({ reason: OwnerLossReason.StorageLost, message: "The volume is gone" })
    throw new VfsOwnerLostError("The volume is gone")
  }

  /** The runtime loses its storage, as a reattach that finds another owner does. */
  lose(loss: OwnerLoss): void {
    this.unlock()
    this.leave(loss)
  }

  private park(): boolean {
    this.files.close()
    this.unlock()
    return true
  }

  private async reattach(): Promise<void> {
    await this.page.beforeReattach
    if (this.release || this.disposed) return
    const { world } = this.page
    // After a clear that split the locks, its I/O Worker refuses the new files at once.
    const cleared = this.locks !== world.locks
    if (!cleared && (await this.lock({ ifAvailable: true }))) {
      this.files.hold()
      return
    }
    const reason = cleared ? OwnerLossReason.StorageLost : OwnerLossReason.Superseded
    this.leave({ reason, message: "The storage is not the one this page left" })
    throw new Error(reason)
  }

  /** Take the workspace lock as this page's kernel Worker. Answers whether it was granted. */
  private lock(options: { readonly ifAvailable?: boolean; readonly signal?: AbortSignal }) {
    const { locks } = this
    const granted = Promise.withResolvers<boolean>()
    const held = Promise.withResolvers<void>()
    const request = locks.as(this.page.kernel, () =>
      locks.request(workspaceLockName(WORKSPACE), options, (lock) => {
        if (!lock) return granted.resolve(false)
        this.release = held.resolve
        granted.resolve(true)
        return held.promise
      }),
    )
    request.catch((error: unknown) => granted.reject(error))
    return granted.promise
  }

  private unlock(): void {
    this.release?.()
    this.release = undefined
  }
}

/** Waits until `ready()` holds, polling every few milliseconds, or fails with `what`. */
export async function until(ready: () => boolean, what: string, capMs = 10_000): Promise<void> {
  const deadline = performance.now() + capMs
  while (!ready()) {
    if (performance.now() > deadline) throw new Error(`Timed out waiting until ${what}`)
    await Bun.sleep(2)
  }
}

/** Waits until `page` leads with a ready runtime that holds the workspace's storage. */
export async function leads(page: TestPage): Promise<void> {
  await until(
    () => page.role === PresenceRole.Leader && Boolean(page.live?.holdsStorage),
    `${page.name} leads`,
  )
  await until(() => announcedReady(page), `${page.name} announced ready`)
}

function announcedReady(page: TestPage): boolean {
  return page.world.posted.some(
    ({ page: from, message }) =>
      from === page.name &&
      message.kind === PresenceMessageKind.Here &&
      message.phase === LeaderPhase.Ready,
  )
}

export async function follows(page: TestPage, leader: TestPage, capMs?: number): Promise<void> {
  await until(
    () => page.role === PresenceRole.Follower && page.presence.state.leaderId === leader.name,
    `${page.name} follows ${leader.name}`,
    capMs,
  )
}

/** Waits until `page` follows `leader` and heard that the leader's storage is still its own. */
export async function followsIntact(page: TestPage, leader: TestPage): Promise<void> {
  await until(
    () =>
      page.presence.state.leaderId === leader.name && page.inbox.followsIntact(page.presence.state),
    `${page.name} follows ${leader.name} and heard its storage is intact`,
  )
}

/** The runtimes `page` started, aborted ones included. */
export const starts = (page: TestPage) => page.runtimes.length

/** The page among `pages` that leads with a ready runtime, once exactly one does. */
export function soleLeader(pages: readonly TestPage[]): TestPage | undefined {
  const leaders = pages.filter((page) => page.role === PresenceRole.Leader && page.live)
  return leaders.length === 1 ? leaders[0] : undefined
}
