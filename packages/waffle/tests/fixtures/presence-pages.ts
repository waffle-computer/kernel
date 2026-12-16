/**
 * Several pages of one origin taking part in a workspace's presence, in one realm: shared fake Web
 * Locks, a broadcast hub standing in for `BroadcastChannel`, a driven lifecycle per page, and a
 * fake runtime whose "kernel" takes the workspace lock as a Worker would. A page can close, which
 * ends its page and Worker locks, or be suspended as WebKit suspends one: its page locks go, its
 * Worker keeps the workspace lock, and it hears nothing until it resumes.
 */
import { workspaceLockName } from "../../vfs/diskfs/workspace-lock.js"
import {
  PageLifecycle,
  StorageParkPolicy,
  type StorageParkParticipant,
} from "../../vfs/ownership/page-lifecycle.js"
import {
  PresenceRole,
  PagePresence,
  type LeaderRuntime,
  type PresenceChannel,
  type PresenceStartup,
  type PresenceState,
} from "../../vfs/ownership/presence.js"
import { PRESENCE_REVISION, type PresenceMessage } from "../../vfs/ownership/presence-protocol.js"
import { OwnerLossReason, type OwnerLoss } from "../../vfs/runtime-error.js"
import { RuntimeStartupStage } from "../../vfs/shared/startup-stage.js"
import { DrivenPage } from "./driven-page.js"
import { FakeLocks } from "./fake-locks.js"

export const WORKSPACE = "presence-ws"

/** A page as the channels see it: one that is suspended or closed neither posts nor hears. */
export interface ChannelPeer {
  readonly name: string
  readonly suspended: boolean
  readonly closed: boolean
}

/** Every channel of the origin: a post reaches every other open subscriber, a task later. */
export class ChannelHub {
  private readonly subscribers = new Set<Subscriber>()
  /** Every message posted, by page, in order. */
  readonly posted: { readonly page: string; readonly message: PresenceMessage }[] = []

  open(page: ChannelPeer, name: string, receive: (data: unknown) => void): PresenceChannel {
    const subscriber: Subscriber = { page, name, receive }
    this.subscribers.add(subscriber)
    return {
      post: (message) => {
        if (page.suspended || page.closed) return
        this.posted.push({ page: page.name, message })
        for (const peer of Array.from(this.subscribers)) {
          if (peer === subscriber || peer.name !== name) continue
          const data = structuredClone(message)
          setTimeout(() => {
            if (this.subscribers.has(peer) && !peer.page.suspended) peer.receive(data)
          })
        }
      },
      close: () => this.subscribers.delete(subscriber),
    }
  }

  drop(page: ChannelPeer): void {
    for (const subscriber of Array.from(this.subscribers))
      if (subscriber.page === page) this.subscribers.delete(subscriber)
  }
}

interface Subscriber {
  readonly page: ChannelPeer
  readonly name: string
  readonly receive: (data: unknown) => void
}

export interface PageOptions {
  readonly visible?: boolean
  readonly revision?: number
  readonly park?: StorageParkPolicy
}

/** The origin: its locks, its channels, and the pages open on it. */
export class PresenceWorld {
  readonly locks = new FakeLocks()
  readonly channels = new ChannelHub()
  readonly pages: TestPage[] = []

  open(name: string, options: PageOptions = {}): TestPage {
    const page = new TestPage(this, name, options)
    this.pages.push(page)
    return page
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
export class TestPage {
  readonly page: DrivenPage
  readonly lifecycle: PageLifecycle
  readonly presence: PagePresence
  readonly states: PresenceState[] = []
  readonly runtimes: FakeRuntime[] = []
  /** A start that fails with this error instead of opening. */
  failStart: Error | undefined
  suspended = false
  closed = false
  private resumeLocks: (() => void) | undefined

  constructor(
    readonly world: PresenceWorld,
    readonly name: string,
    private readonly options: PageOptions,
  ) {
    this.page = new DrivenPage(!(options.visible ?? true))
    this.lifecycle = new PageLifecycle(this.page)
    this.presence = new PagePresence(
      WORKSPACE,
      { start: (startup) => this.start(startup) },
      {
        locks: world.locks.manager(name),
        lifecycle: this.lifecycle,
        channel: (channel, receive) => world.channels.open(this, channel, receive),
        newId: () => name,
        revision: options.revision ?? PRESENCE_REVISION,
        probeWindowMs: 30,
        suspendedLeaderMs: 150,
      },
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
    this.world.locks.exit(this.name)
    this.world.locks.exit(this.kernel)
  }

  /** WebKit suspends the page: page locks go, the Worker keeps its locks, the page hears nothing. */
  suspend(): void {
    this.suspended = true
    this.resumeLocks = this.world.locks.suspend(this.name)
  }

  resume(): void {
    this.suspended = false
    this.resumeLocks?.()
    this.resumeLocks = undefined
  }

  private async start(startup: PresenceStartup): Promise<LeaderRuntime> {
    if (this.failStart) throw this.failStart
    const runtime = new FakeRuntime(this, this.options.park ?? StorageParkPolicy.Never)
    this.runtimes.push(runtime)
    try {
      await runtime.open(startup)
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
    }
    this.leave = page.lifecycle.watch(participant)
  }

  /** The runtime's kernel holds the workspace lock. */
  get holdsStorage(): boolean {
    return this.release !== undefined
  }

  async open({ signal, onStartupStage }: PresenceStartup): Promise<void> {
    onStartupStage(RuntimeStartupStage.Opening)
    const abort = AbortSignal.any([signal, this.abandoned.signal])
    const free = await this.lock({ ifAvailable: true })
    if (!free) {
      onStartupStage(RuntimeStartupStage.LockWaiting)
      await this.lock({ signal: abort })
    }
    if (abort.aborted) throw abort.reason
    onStartupStage(RuntimeStartupStage.LockAcquired)
    this.opening = false
    onStartupStage(RuntimeStartupStage.Ready)
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.opening = false
    this.unlock()
    this.leave()
  }

  private park(): boolean {
    this.unlock()
    return true
  }

  private async reattach(): Promise<void> {
    if (this.release || this.disposed) return
    if (await this.lock({ ifAvailable: true })) return
    const loss = { reason: OwnerLossReason.Superseded, message: "Another page wrote the workspace" }
    this.leave(loss)
    throw new Error(loss.message)
  }

  /** Take the workspace lock as this page's kernel Worker. Answers whether it was granted. */
  private lock(options: { readonly ifAvailable?: boolean; readonly signal?: AbortSignal }) {
    const { locks } = this.page.world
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

/** The page among `pages` that leads with a ready runtime, once exactly one does. */
export function soleLeader(pages: readonly TestPage[]): TestPage | undefined {
  const leaders = pages.filter((page) => page.role === PresenceRole.Leader && page.live)
  return leaders.length === 1 ? leaders[0] : undefined
}
