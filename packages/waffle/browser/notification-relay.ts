import { LifetimeAnchors, lifetimeLocks } from "../core/lifetime.js"
import {
  bunWorkers,
  WorkerLifetimeType,
  type HoldWorkerLifetime,
  type WorkerLifetimeReply,
} from "../core/worker-exit-lock.js"
import { MessageChannelConstructor } from "../proc/intrinsics/host.js"
import { allocateSharedControl } from "../memory/control.js"
import {
  type NotificationRelayType,
  NotificationCell,
  NotificationFence,
} from "./notification-layout.js"
import {
  createModuleWorker,
  RuntimeService,
  serviceWorkerSource,
  type WorkerSource,
} from "./worker/source.js"

/** Size in bytes of each notification bridge's shared state buffer (sequence, fence, active park). */
export const NOTIFICATION_STATE_BYTES = 12

/** Bounded grace window for a newly started relay Worker to report its lifetime anchors. */
const RELAY_IDENTIFY_MS = 2000

/** How long a relay may take to answer a drop. Its Worker never blocks, so silence means it is lost. */
export const RELAY_ANSWER_MS = 10_000

/** A second, shorter limit after the first one. See `SharedRelay.limitAnswer`. */
export const RELAY_RESUME_MS = 2000

export interface NotificationConnection {
  readonly port: MessagePort
  /** Sequence, external lifetime fence, then the id of the guest's active park (0: none). */
  readonly state: Int32Array
}

export interface NotificationWord {
  readonly cells: Int32Array
  readonly index: number
}

export type NotificationRelayRequest =
  | { readonly type: typeof NotificationRelayType.Arm; readonly words: readonly NotificationWord[] }
  /** The guest is about to block having observed `values`, one per armed word. It stored `id`
   * in state[2] first and clears it when the blocking call returns. */
  | {
      readonly type: typeof NotificationRelayType.Park
      readonly id: number
      readonly values: readonly number[]
    }
  | { readonly type: typeof NotificationRelayType.Dispose }

export type NotificationRelayReply =
  | { readonly type: typeof NotificationRelayType.Armed }
  | { readonly type: typeof NotificationRelayType.Error; readonly message: string }

/** Page to relay Worker: one message adds a guest connection, the other removes it. */
export type NotificationRelayControl =
  | (NotificationConnection & { readonly id: number })
  | { readonly drop: number }

/** Relay Worker to page, about one connection. */
export interface NotificationRelayNotice {
  readonly id: number
  readonly type: "failed" | "disposed" | "dropped"
}

export interface NotificationBridge {
  readonly connection: NotificationConnection
  /** Settles once the relay can no longer publish to this connection: after the relay
   * dropped it, or after the host's termination operation returns for the last one. */
  readonly closed: Promise<void>
  /**
   * Settles once the underlying `SharedRelay` Worker physically exits (via Web Locks lifetime
   * anchors or Bun's trusted `close` event), distinct from an individual bridge's `"dropped"`
   * acknowledgment and from `terminate()` returning before physical exit. Resolves `true` on
   * proven physical exit, `false` if termination threw/rejected or exit cannot be proven.
   */
  readonly relayStopped: Promise<boolean>
  dispose(): Promise<void>
}

interface RelayExitWatch {
  readonly lifetime: LifetimeAnchors
  ready: boolean
}

function isLifetimeReply(
  data: NotificationRelayNotice | WorkerLifetimeReply | undefined,
): data is WorkerLifetimeReply {
  return typeof data === "object" && data !== null && data.type === WorkerLifetimeType.REPORT
}

/** One relay Worker serves every bridge on this page that uses the same source. It
 * lives while any of those bridges does and is terminated with the last one. */
class SharedRelay {
  private readonly worker: Worker
  /** Live bridges by connection id: their dispose, for relay-reported failures. */
  private readonly members = new Map<number, () => Promise<void>>()
  /** Execs that keep the relay for a new program whose bridge does not exist yet. */
  private readonly holds = new Set<object>()
  /** Removed bridges waiting for the relay to acknowledge their drop. */
  private readonly drops = new Map<number, ReturnType<typeof Promise.withResolvers<void>>>()
  private readonly exit = Promise.withResolvers<boolean>()
  private nextId = 1
  private posted = false
  private stopping: Promise<void> | undefined
  private exitSettled = false
  /** The Worker is proven gone. */
  private gone = false
  /** A stop that no bridge waits for. The next hold to end gets its result. */
  private unreportedStop: Promise<void> | undefined
  private watchingClose = false
  private detachClose: (() => void) | undefined
  private watch: RelayExitWatch | undefined
  private identified: ReturnType<typeof Promise.withResolvers<void>> | undefined

  readonly stopped: Promise<boolean> = this.exit.promise

  constructor(
    readonly source: string | (() => Worker),
    private readonly registry: Map<string | (() => Worker), SharedRelay>,
    locksOverride?: LockManager,
  ) {
    this.worker = createModuleWorker(source)
    this.worker.onerror = () => this.lose()
    this.worker.onmessage = ({
      data,
    }: MessageEvent<NotificationRelayNotice | WorkerLifetimeReply>) => {
      if (isLifetimeReply(data)) {
        this.identify(data)
        return
      }
      const id = data?.id
      if (data?.type === "dropped") return this.acknowledge(id)
      if (id !== undefined) {
        void this.members
          .get(id)?.()
          .catch(() => {})
      }
    }
    this.installExitWitness(locksOverride)
  }

  /** The Worker failed or is gone. Its bridges close, and the next bridge starts another relay. */
  private lose(): void {
    this.removeFromRegistry()
    this.resolveIdentified()
    this.holds.clear()
    for (const dispose of Array.from(this.members.values())) void dispose().catch(() => {})
    this.releaseIfUnused()
  }

  private exited(): void {
    this.settleExit(true)
    this.lose()
  }

  /** Posts the connection; throws before the relay knows it. */
  add(port: MessagePort, state: Int32Array, dispose: () => Promise<void>): number {
    const id = this.nextId++
    this.worker.postMessage({ id, port, state } satisfies NotificationRelayControl, [port])
    this.posted = true
    this.members.set(id, dispose)
    return id
  }

  /** Resolves once the relay dropped the connection, or once its Worker was terminated or lost. */
  remove(id: number): Promise<void> {
    const known = this.members.delete(id)
    if (this.unused) return this.stop()
    if (!known) return Promise.resolve()
    const dropped = Promise.withResolvers<void>()
    this.drops.set(id, dropped)
    const answered = this.limitAnswer()
    dropped.promise.then(answered, answered)
    try {
      this.worker.postMessage({ drop: id } satisfies NotificationRelayControl)
    } catch {
      this.acknowledge(id)
    }
    return dropped.promise
  }

  /** Gives the relay up unless the result is called in time. */
  private limitAnswer(): () => void {
    let cap = setTimeout(() => {
      // The second timer lets a page that was suspended handle the answers that came meanwhile.
      cap = setTimeout(() => this.lose(), RELAY_RESUME_MS)
    }, RELAY_ANSWER_MS)
    return () => clearTimeout(cap)
  }

  /**
   * Keeps the relay running, with or without a bridge, until the result is called or it is lost.
   * The result rejects if the browser refused to stop the relay and no bridge was told.
   */
  hold(): () => Promise<void> {
    const hold = {}
    this.holds.add(hold)
    return () => {
      this.holds.delete(hold)
      this.releaseIfUnused()
      const stop = this.unreportedStop ?? Promise.resolve()
      this.unreportedStop = undefined
      return stop
    }
  }

  private get unused(): boolean {
    return !this.members.size && !this.holds.size
  }

  /** Stop the relay if bridge setup failed before `add()`, or once the last hold ended. */
  releaseIfUnused(): void {
    if (this.stopping || !this.unused) return
    // A bridge that still waits for its drop gets the result of the stop.
    const reported = this.drops.size > 0
    const stop = this.stop()
    stop.catch(() => {})
    if (!reported) this.unreportedStop = stop
  }

  private installExitWitness(locksOverride?: LockManager): void {
    const locks = locksOverride ?? (bunWorkers ? undefined : lifetimeLocks())
    if (locks) {
      const lifetime = new LifetimeAnchors(locks, "waffle-notify")
      this.watch = { lifetime, ready: false }
      try {
        this.worker.postMessage({
          type: WorkerLifetimeType.HOLD,
          arm: lifetime.arm,
        } satisfies HoldWorkerLifetime)
      } catch (error) {
        this.releaseWatch()
        try {
          this.worker.terminate()
        } catch {
          /* Best-effort cleanup of a relay that failed before any bridge attached. */
        }
        throw error
      }
      return
    }
    if (!bunWorkers || typeof this.worker.addEventListener !== "function") return
    const onClose = (event: Event): void => {
      if (!event.isTrusted) return
      this.exited()
    }
    this.detachClose = () => this.worker.removeEventListener?.("close", onClose)
    this.worker.addEventListener("close", onClose)
    this.watchingClose = true
  }

  private identify({ name, client }: WorkerLifetimeReply): void {
    const watch = this.watch
    if (!watch || watch.lifetime.arm.exit !== name || watch.ready) return
    this.resolveIdentified()
    if (!client) {
      this.releaseWatch()
      return
    }
    watch.ready = true
    watch.lifetime.identify(client)
    watch.lifetime.awaitExit(
      () => this.exited(),
      () => this.settleExit(false),
      false,
    )
  }

  private awaitIdentified(boundMs: number): Promise<void> | undefined {
    if (!this.watch || this.watch.ready) return undefined
    if (this.identified) return this.identified.promise
    const wait = (this.identified = Promise.withResolvers<void>())
    const cap = setTimeout(wait.resolve, boundMs)
    void wait.promise.then(() => clearTimeout(cap))
    return wait.promise
  }

  private resolveIdentified(): void {
    const pending = this.identified
    this.identified = undefined
    pending?.resolve()
  }

  private removeFromRegistry(): void {
    if (this.registry.get(this.source) === this) this.registry.delete(this.source)
  }

  private acknowledge(id: number): void {
    const dropped = this.drops.get(id)
    this.drops.delete(id)
    dropped?.resolve()
  }

  private stop(): Promise<void> {
    this.removeFromRegistry()
    if (this.stopping) return this.stopping
    if (!this.exitSettled) leaving.add(this)
    const waitIdentify =
      this.posted && this.watch && !this.watch.ready
        ? this.awaitIdentified(RELAY_IDENTIFY_MS)
        : undefined
    const terminate = (): Promise<void> => {
      let rawStopped: unknown
      let stopped: Promise<void>
      try {
        rawStopped = this.worker.terminate()
        stopped = Promise.resolve(rawStopped as void | Promise<void>)
      } catch (error) {
        this.failExitProof()
        return Promise.reject(error)
      }
      stopped.then(
        () => this.expectPhysicalExit(rawStopped),
        () => this.failExitProof(),
      )
      return stopped
    }
    const stopNow = () => (waitIdentify ? waitIdentify.then(terminate) : terminate())
    const stopped = this.gone ? Promise.resolve() : stopNow()
    this.stopping = stopped
    // Termination supersedes outstanding acknowledgments: those drops settle with its result.
    for (const [id, dropped] of Array.from(this.drops)) {
      this.drops.delete(id)
      stopped.then(dropped.resolve, dropped.reject)
    }
    return stopped
  }

  private expectPhysicalExit(rawStopped: unknown): void {
    if (this.exitSettled) return
    if (!this.posted) {
      this.releaseWatch()
      this.clearClose()
      this.settleExit(true)
      return
    }
    const watch = this.watch
    if (watch?.ready) {
      watch.lifetime.expectExit(rawStopped)
      return
    }
    if (this.watchingClose) return
    this.releaseWatch()
    this.settleExit(false)
  }

  private failExitProof(): void {
    this.releaseWatch()
    this.clearClose()
    this.settleExit(false)
  }

  private releaseWatch(): void {
    this.watch?.lifetime.release()
    this.watch = undefined
    this.resolveIdentified()
  }

  private clearClose(): void {
    const detach = this.detachClose
    this.detachClose = undefined
    detach?.()
  }

  private settleExit(proven: boolean): void {
    if (this.exitSettled) return
    this.exitSettled = true
    this.gone = proven
    leaving.delete(this)
    this.releaseWatch()
    this.clearClose()
    this.exit.resolve(proven)
  }
}

/** Relays that stopped and may still hold their Worker slot. */
const leaving = new Set<SharedRelay>()
const relays = new Map<string | (() => Worker), SharedRelay>()
const relaysByLocks = new WeakMap<LockManager, Map<string | (() => Worker), SharedRelay>>()

function relayMapFor(locksOverride?: LockManager): Map<string | (() => Worker), SharedRelay> {
  if (!locksOverride) return relays
  let scoped = relaysByLocks.get(locksOverride)
  if (!scoped) {
    scoped = new Map()
    relaysByLocks.set(locksOverride, scoped)
  }
  return scoped
}

function relayKey(source: WorkerSource): string | (() => Worker) {
  return source instanceof URL ? source.href : source
}

function relayFor(source: WorkerSource, locksOverride?: LockManager): SharedRelay {
  const registry = relayMapFor(locksOverride)
  const key = relayKey(source)
  let relay = registry.get(key)
  if (!relay) {
    relay = new SharedRelay(key, registry, locksOverride)
    registry.set(key, relay)
  }
  return relay
}

function createBridge(
  source: WorkerSource | undefined,
  locksOverride?: LockManager,
  allocate?: (length: number) => SharedArrayBuffer,
): NotificationBridge {
  const worker = serviceWorkerSource(RuntimeService.Notification, source)
  const channel = new MessageChannelConstructor()
  let state: Int32Array
  let relay: SharedRelay | undefined
  try {
    relay = relayFor(worker, locksOverride)
    state = new Int32Array((allocate ?? allocateSharedControl)(NOTIFICATION_STATE_BYTES))
  } catch (error) {
    relay?.releaseIfUnused()
    channel.port1.close()
    channel.port2.close()
    throw error
  }
  let disposed = false
  let id = 0
  let finish!: () => void
  let fail!: (reason: unknown) => void
  const closed = new Promise<void>((resolve, reject) => {
    finish = resolve
    fail = reject
  })
  const dispose = (): Promise<void> => {
    if (disposed) return closed
    disposed = true
    Atomics.store(state, NotificationCell.Fence, NotificationFence.Closed)
    Atomics.add(state, NotificationCell.Sequence, 1)
    Atomics.notify(state, NotificationCell.Sequence)
    channel.port2.close()
    relay.remove(id).then(finish, fail)
    return closed
  }
  try {
    id = relay.add(channel.port1, state, dispose)
  } catch (error) {
    channel.port1.close()
    void dispose().catch(() => {})
    throw error
  }
  return {
    connection: { port: channel.port2, state },
    closed,
    relayStopped: relay.stopped,
    dispose,
  }
}

/**
 * Keep the page's relay, if one runs, until the result is called. An exec passes the relay from its
 * old program to its new one this way. Without it the relay stops with the old program and may
 * still hold its Worker slot when the new one asks for another. The result rejects if it stopped
 * the relay and the browser refused.
 */
export function holdNotificationRelay(source?: WorkerSource): (() => Promise<void>) | undefined {
  const key = relayKey(serviceWorkerSource(RuntimeService.Notification, source))
  return relays.get(key)?.hold()
}

/** Keep the page's relay until the result is called, and start one if none runs. */
export function startNotificationRelay(source?: WorkerSource): () => Promise<void> {
  return relayFor(serviceWorkerSource(RuntimeService.Notification, source)).hold()
}

/**
 * Settles once the relays that stopped have left their Worker slots, or cannot prove it. Undefined
 * while a relay runs, because the next bridge joins that one, and when none is leaving.
 */
export function leavingNotificationRelay(source?: WorkerSource): Promise<void> | undefined {
  const key = relayKey(serviceWorkerSource(RuntimeService.Notification, source))
  if (relays.has(key)) return
  const exits = Array.from(leaving)
    .filter((relay) => relay.source === key)
    .map((relay) => relay.stopped)
  if (exits.length) return Promise.all(exits).then(() => {})
}

/** Page-owned. No guest closure is needed to fence or stop forwarding to the guest. */
export function createNotificationBridge(
  source?: WorkerSource,
  allocate?: (length: number) => SharedArrayBuffer,
): NotificationBridge {
  return createBridge(source, undefined, allocate)
}

/** Internal test seam: drives `SharedRelay`'s Web Locks exit witness against an injected `LockManager`. */
export function createNotificationBridgeWithLocks(
  source: WorkerSource | undefined,
  locks: LockManager,
  allocate?: (length: number) => SharedArrayBuffer,
): NotificationBridge {
  return createBridge(source, locks, allocate)
}
