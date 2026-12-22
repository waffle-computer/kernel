import { continuationImageOf } from "../../../interrupt/companion-store.js"
import { RollbackError } from "../../rollback-error.js"
import { ProcessErrno } from "../../../proc/types.js"
import type { WakeIdentity } from "../../../core/control/sleep.js"
import { untilAborted } from "../../../core/control/until-aborted.js"
import { OwnerControlType, type OwnerPageType } from "../../../proc/owner/message-types.js"
import type { SleepControlMessage, SleepPageMessage } from "../../../proc/owner/service-messages.js"
import { idleRoom, noRoom } from "../threads/memory-room.js"
import type { WorkerProcessTransport } from "../../../proc/worker-client.js"
import { processStartRecord } from "../../process-start.js"
import { attachWakeLane, type DormantFilesystemIdentity } from "../../shared-fs-sleep.js"
import {
  RestoreKind,
  type CapturedImage,
  type RuntimeWorkerMessage,
  type SleepRestoreSource,
} from "../../worker/contracts.js"
import { WorkerMessageType } from "../../worker/message-types.js"
import type { WorkerLaunchOptions } from "../contracts.js"
import type { RuntimeChild } from "../image-records.js"
import { handleControlAllocation } from "../threads/child-messages.js"
import type { MainImage, MainImageLauncher } from "../threads/main-launch.js"
import type { MainStopHost } from "../threads/main-stop.js"
import type { ThreadParkHold, ThreadParkManager } from "../threads/park.js"
import { constructRestoreImage } from "../threads/restore-image.js"
import type { WorkerImage } from "../worker-image.js"
import type { WorkerAdmission, WorkerAdmissions } from "../worker-plan.js"
import type { ReadyWorkerPool } from "../worker-pool.js"
import type { MainLaunchPlan } from "./plan.js"
import { stopSleepImage } from "./stop.js"

type Events = Parameters<WorkerImage["publish"]>[3]
export type WakeRequest = Extract<SleepPageMessage, { type: typeof OwnerPageType.WAKE_REQUEST }>

export interface WakeHost extends MainStopHost {
  readonly workers: ReadyWorkerPool
  readonly admissions: WorkerAdmissions
  readonly plan: MainLaunchPlan
  readonly main: MainImageLauncher
  readonly parks: ThreadParkManager
  prepareCompanion(module: WebAssembly.Module, signal: AbortSignal): Promise<WebAssembly.Module>
  send(message: SleepControlMessage): void
  adopt(child: RuntimeChild, options: WorkerLaunchOptions): Events
  forgetLane(contextKey: number): void
}

export interface SleepSource {
  readonly identity: RuntimeChild["identity"]
  readonly transport: WorkerProcessTransport
  readonly options: WorkerLaunchOptions
  readonly snapshot: CapturedImage
  readonly lazyOrdinals: readonly number[]
  readonly context: RuntimeChild["context"]
  readonly binding: NonNullable<RuntimeChild["binding"]>
  readonly adapter: RuntimeChild["adapter"]
}

function sameWake(a: WakeIdentity, b: WakeIdentity) {
  return a.sleepId === b.sleepId && a.wakeEpoch === b.wakeEpoch
}

/** Only allocation receipts bypass adoption. After forwarding ready, only the owner may reject. */
export class WakeEvents implements Events {
  private held: (RuntimeWorkerMessage | ErrorEvent)[] = []
  private ready = false
  private forwarding = false
  private rejected = false
  private adopted?: Events
  private pending?: {
    allocation(
      data: Extract<
        RuntimeWorkerMessage,
        { type: typeof WorkerMessageType.SHARED_CONTROL_ALLOCATION }
      >,
    ): void
    send(message: SleepControlMessage): void
    socketReady?(): Promise<boolean> | undefined
  }
  failed = false

  constructor(
    readonly wake: WakeIdentity,
    pending: NonNullable<WakeEvents["pending"]>,
  ) {
    this.pending = pending
  }

  message(data: RuntimeWorkerMessage): void {
    if (this.adopted) return this.adopted.message(data)
    if (!this.pending) return
    if (data.type === WorkerMessageType.SHARED_CONTROL_ALLOCATION)
      return this.pending.allocation(data)
    if (this.failed || this.rejected) return
    if (data.type === WorkerMessageType.WAKE_FAILED) {
      if (sameWake(this.wake, data.wake)) this.fail(data.errno)
      return
    }
    if (data.type === WorkerMessageType.WAKE_READY) {
      if (!this.forwarding && sameWake(this.wake, data.wake)) void this.forwardReady()
      return
    }
    this.held.push(data)
  }

  private async forwardReady(): Promise<void> {
    this.forwarding = true
    const attached = this.pending?.socketReady?.()
    if (attached && !(await attached.catch(() => false))) return this.fail(ProcessErrno.AGAIN)
    if (!this.pending || this.failed || this.rejected) return
    this.ready = true
    this.pending.send({ type: OwnerControlType.WAKE_READY, wake: this.wake })
  }

  reject(): void {
    this.rejected = true
    this.held = []
  }

  error(event: ErrorEvent): void {
    if (this.adopted) return this.adopted.error(event)
    event.preventDefault()
    if (this.ready) this.held.push(event)
    else this.fail(ProcessErrno.AGAIN)
  }

  publicationFailed(error: unknown): void {
    this.fail(noRoom(error) ? ProcessErrno.NOMEM : ProcessErrno.AGAIN)
  }

  private fail(errno: number) {
    if (this.failed || this.rejected || this.ready || !this.pending) return
    this.failed = true
    this.pending.send({ type: OwnerControlType.WAKE_FAILED, wake: this.wake, errno })
  }

  get canAdopt(): boolean {
    return this.ready && !this.rejected && Boolean(this.pending)
  }

  adopt(events: Events): void {
    this.pending = undefined
    this.adopted = events
    const held = this.held
    this.held = []
    for (const data of held) {
      if ("preventDefault" in data) events.error(data)
      else events.message(data)
    }
  }

  discard(): void {
    this.held = []
    this.pending = undefined
  }
}

/** A hidden image is never installed in children or the transport until WAKE_COMMITTED. */
export class HiddenWake {
  readonly events: WakeEvents
  private startEpoch?: number
  private readonly cancel = new AbortController()
  private readonly launching: Promise<void>
  private cleanupFailure?: { error: unknown }
  private main?: MainImage
  private rollback?: (unmapped: boolean) => Promise<void>

  constructor(
    private readonly deps: WakeHost,
    private readonly source: SleepSource,
    request: WakeRequest,
    fence: Promise<DormantFilesystemIdentity>,
  ) {
    this.events = new WakeEvents(request.wake, {
      send: (message) => deps.send(message),
      allocation: (data) => handleControlAllocation(deps, this.main!, source.options, data),
      socketReady: () => this.main?.socketLane?.attached?.then((attached) => Boolean(attached)),
    })
    this.launching = fence
      .then((dormant) => this.launch(dormant, request))
      .catch((error) => {
        if (error instanceof RollbackError) this.cleanupFailure = { error: error.cleanup }
        if (this.cancel.signal.aborted) return
        // Idle Workers may hold what this needs. The next try comes after a delay, so none waits here.
        void idleRoom(error, deps.workers)?.catch((failure: unknown) => deps.host.report(failure))
        this.events.publicationFailed(error)
      })
  }

  get epoch(): number {
    return this.startEpoch ?? this.deps.admissions.gate.externalCapacityEpoch
  }

  private async prepareSource({ wake, wait }: WakeRequest): Promise<SleepRestoreSource> {
    const { source, deps, cancel } = this
    const { wakeSnapshot } = await import("../continuation/snapshot.js")
    cancel.signal.throwIfAborted()
    const snapshot = wakeSnapshot(source.snapshot)
    const activeData = continuationImageOf(source.context.module)?.activeData
    const restore = { kind: RestoreKind.SLEEP, wake, wait, snapshot, activeData } as const
    if (!source.lazyOrdinals.length) return restore
    const companionModule = await deps.prepareCompanion(source.context.module, cancel.signal)
    return { ...restore, companionModule, lazyOrdinals: source.lazyOrdinals }
  }

  private async launch(dormant: DormantFilesystemIdentity, request: WakeRequest) {
    const { signal } = this.cancel
    signal.throwIfAborted()
    const { transport, options, context } = this.source
    this.startEpoch = this.deps.admissions.gate.externalCapacityEpoch
    const restore = await this.prepareSource(request)
    signal.throwIfAborted()
    const hold = await this.deps.plan.reserve(
      transport,
      context.request.executable,
      context.module,
      false,
      true,
      signal,
    )
    try {
      signal.throwIfAborted()
      const { main, admission, posted } = await this.prepare(dormant, hold)
      signal.throwIfAborted()
      const constructing = constructRestoreImage(this.deps, main, options, () => !signal.aborted)
      // The Worker whose slot this needs may never leave. Nothing starts once the wake is cancelled.
      if (constructing) await untilAborted(constructing, signal)
      signal.throwIfAborted()
      this.deps.main.publish(main, options, admission, posted, this.events, undefined, restore)
    } finally {
      hold.release()
    }
  }

  private async prepare(
    dormant: DormantFilesystemIdentity,
    hold: Awaited<ReturnType<MainLaunchPlan["reserve"]>>,
  ) {
    const { deps, source, events } = this
    const { transport, options, context } = source
    let park: ThreadParkHold | undefined
    let admission: WorkerAdmission | undefined
    try {
      const lane = await hold.attach(() => {
        park = deps.parks.allocate(transport.pid)
        return attachWakeLane(dormant, events.wake.wakeEpoch, park.vfsHold())
      })
      this.rollback = lane.rollback
      this.cancel.signal.throwIfAborted()
      const { laneId } = lane.identity
      const start = processStartRecord(context)
      deps.parks.stageForLane(laneId, park!)
      admission = this.claim(laneId)
      const main = (this.main = deps.main.prepare(
        transport,
        source.identity,
        start,
        options,
        admission,
        undefined,
        lane.identity,
      ))
      main.sleepWake = events.wake
      main.sleepDetach = true
      const posted = deps.main.attach(main, options, admission)
      if (!main.ownerImage) throw new Error("Wake registration refused")
      return { main, posted, admission }
    } finally {
      admission?.attachHeadroom?.release()
      if (!this.main) park?.abortUnposted()
    }
  }

  private claim(laneId: number) {
    const { transport, context, options } = this.source
    try {
      return this.deps.admissions.admit(
        transport,
        context.request.executable,
        laneId,
        options,
        undefined,
      )
    } finally {
      this.deps.parks.forgetStagedLane(laneId)
    }
  }

  adopt(): void {
    const { source, main } = this
    if (!main || !this.events.canAdopt) throw new Error("Wake committed without a ready Worker")
    const child = Object.assign(main, {
      context: source.context,
      binding: source.binding,
      adapter: source.adapter,
      sleepDetach: false,
      sleepWake: undefined,
    })
    source.binding.current = child
    source.transport.data = { ...(source.transport.data as object), filesystem: child.filesystem }
    child.workerImage!.adopt(child.context.outcome)
    this.rollback = undefined
    this.events.adopt(this.deps.adopt(child, source.options))
  }

  async reject(): Promise<void> {
    this.events.reject()
    this.cancel.abort()
    await this.launching
    let unmapped = !this.main
    try {
      if (this.main) unmapped = await stopSleepImage(this.deps, this.main)
    } finally {
      this.events.discard()
      if (this.main) this.deps.forgetLane(this.main.filesystem.contextKey)
      this.main = undefined
      await this.rollback?.(unmapped)
    }
    if (this.cleanupFailure) throw this.cleanupFailure.error
    if (!unmapped) throw new Error("Wake Worker exit unproven")
  }
}
