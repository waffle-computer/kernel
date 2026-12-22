import type { SleepJoinKey, WakeIdentity } from "../../../core/control/sleep.js"
import { OwnerControlType, OwnerPageType } from "../../../proc/owner/message-types.js"
import type { SleepPageMessage } from "../../../proc/owner/service-messages.js"
import { ProcessExitKind, type ProcessExit } from "../../../proc/types.js"
import { detachSleepContext, type DormantFilesystemIdentity } from "../../shared-fs-sleep.js"
import type { RuntimeWorkerMessage } from "../../worker/contracts.js"
import { WorkerMessageType } from "../../worker/message-types.js"
import type { RuntimeChild } from "../image-records.js"
import { sameJoin, SleepReceipts } from "./receipt.js"
import { stopSleepImage } from "./stop.js"
import { HiddenWake, type SleepSource, type WakeHost, type WakeRequest } from "./wake.js"

interface SleepHost extends WakeHost {
  privateProcesses(): boolean
  current(child: RuntimeChild): boolean
  idle(child: RuntimeChild): Promise<boolean>
  joinExec(transport: RuntimeChild["transport"]): Promise<void> | void
  stopped(pid: number, stop: Promise<void>): void
}

interface Sleeper {
  readonly joinKey: SleepJoinKey
  readonly sleepId: number
  readonly contextKey: number
  readonly source: SleepSource
  teardown: Promise<DormantFilesystemIdentity>
  lastEpoch: number
  failures: number
  wake?: HiddenWake
  retry?: AbortController
  retiring?: Promise<void>
  /** Why an image of this process could not be stopped. It fails the stop, not the exit. */
  stopFailure?: PromiseRejectedResult
  stop?: Promise<void>
}

/** The owner selects the outcome. The page owns the snapshot and all physical stop fences. */
export class PageSleep {
  private readonly sleepers = new Map<number, Sleeper>()
  private readonly byId = new Map<number, Sleeper>()
  private readonly receipts: SleepReceipts
  private disabled = false

  constructor(private readonly deps: SleepHost) {
    this.receipts = new SleepReceipts({
      source: (key) => this.source(key),
      idle: (child) => deps.idle(child),
      send: (message) => deps.send(message),
    })
  }

  private source(key: SleepJoinKey): RuntimeChild | undefined {
    if (this.disabled || !this.deps.privateProcesses() || this.deps.host.suspended()) return
    const child = this.deps.children.get(key.pid)
    if (
      !child?.sleep ||
      !child.ownerImage ||
      child.ownerImage !== key.sourceImageKey ||
      child.generation !== key.generation ||
      !this.deps.current(child) ||
      !child.workerImage?.posted ||
      !child.workerImage.exitProvable
    )
      return
    if (
      child.workerImage.guestEnded ||
      child.failed ||
      child.stopped ||
      child.stopping ||
      child.replacing ||
      child.revocation
    )
      return
    return child
  }

  track(child: RuntimeChild): void {
    if (
      !child.sleep ||
      this.disabled ||
      !this.deps.privateProcesses() ||
      this.deps.host.suspended()
    )
      return
    const park = child.threadPark!
    this.deps.admissions.gate.track(child.sleep.control, () => park.wake())
  }

  retire(child: Pick<RuntimeChild, "ownerImage" | "sleep">): void {
    this.receipts.retire(child)
    if (child.sleep) this.deps.admissions.gate.untrack(child.sleep.control)
  }

  worker(child: RuntimeChild, data: RuntimeWorkerMessage): boolean {
    if (data.type === WorkerMessageType.SLEEP_CAPTURE) {
      void this.receipts.capture(child, data.joinKey, data.snapshot)
      return true
    }
    if (
      data.type === WorkerMessageType.SLEEP_ELIGIBLE ||
      data.type === WorkerMessageType.SLEEP_REFUSED
    ) {
      if (!child.sleep || !this.deps.current(child)) return true
      const { gate } = this.deps.admissions
      if (data.type === WorkerMessageType.SLEEP_ELIGIBLE) gate.eligible(child.sleep.control)
      else gate.refused(child.sleep.control, data.token)
      return true
    }
    return (
      data.type === WorkerMessageType.SLEEP_EXITED ||
      data.type === WorkerMessageType.WAKE_READY ||
      data.type === WorkerMessageType.WAKE_FAILED
    )
  }

  receive(message: SleepPageMessage): void {
    switch (message.type) {
      case OwnerPageType.SLEEP_BEGIN:
        void this.receipts.begin(message.joinKey)
        return
      case OwnerPageType.SLEEP_ABORTED:
        this.receipts.close(message.joinKey)
        return
      case OwnerPageType.SLEEP_COMMITTED:
        this.commit(message.joinKey, message.sleepId)
        return
      case OwnerPageType.SLEEP_TERMINATED:
        this.terminate(message.joinKey, message.outcome)
        return
      case OwnerPageType.WAKE_REQUEST:
        this.launch(message)
        return
      case OwnerPageType.WAKE_REJECTED:
        this.reject(message.wake)
        return
      case OwnerPageType.WAKE_COMMITTED:
        this.adopt(message.wake)
    }
  }

  private commit(joinKey: SleepJoinKey, sleepId: number): void {
    const receipt = this.receipts.close(joinKey)
    if (!receipt?.snapshot || !receipt.lazyOrdinals) return
    const { child, snapshot, lazyOrdinals } = receipt
    const { transport, context, identity, adapter, binding } = child
    if (
      !binding ||
      binding.current !== child ||
      this.deps.children.get(context.pid) !== child ||
      child.stopping ||
      child.revocation
    )
      return
    // current() checks the live child map. Removing this image must not itself force a wake.
    const wakeOnCommit = this.disabled || !this.deps.current(child)
    binding.current = undefined
    this.deps.children.delete(context.pid)
    const record: Sleeper = {
      joinKey,
      sleepId,
      contextKey: child.filesystem.contextKey,
      source: {
        transport,
        context,
        identity,
        binding,
        adapter,
        options: child.continuation!,
        snapshot,
        lazyOrdinals,
      },
      lastEpoch: 0,
      failures: 0,
      teardown: Promise.resolve().then(() => this.detach(child)),
    }
    this.sleepers.set(context.pid, record)
    this.byId.set(sleepId, record)
    this.watchFence(record)
    if (wakeOnCommit) this.request(context.pid)
  }

  private async detach(child: RuntimeChild): Promise<DormantFilesystemIdentity> {
    const { deps } = this
    const { transport, filesystem } = child
    const data = {
      ...(transport.data as object),
      filesystem: { contextKey: filesystem.contextKey },
    }
    transport.data = data
    // The original descriptor transfers have been consumed. The live FsContext owns the table.
    transport.bindings = []
    transport.resources = []
    let proven = false
    try {
      proven = await stopSleepImage(deps, child)
    } finally {
      deps.forgetLane(filesystem.contextKey)
      if (!proven) {
        this.retire(child)
        await detachSleepContext(filesystem, false)
      }
    }
    if (!proven) throw new Error("Sleeping Worker exit unproven")
    try {
      const dormant = await detachSleepContext(filesystem, true)
      data.filesystem = dormant
      deps.admissions.externalRelease()
      return dormant
    } finally {
      this.retire(child)
    }
  }

  private watchFence(record: Sleeper): void {
    void record.teardown.catch((error) => {
      if (!record.retiring) record.source.context.fail(error)
      this.deps.host.report(error)
    })
  }

  private launch(message: WakeRequest): void {
    const { sleepId, wakeEpoch } = message.wake
    const record = this.byId.get(sleepId)
    if (
      !record ||
      record.retiring ||
      record.wake ||
      wakeEpoch <= record.lastEpoch ||
      !sameJoin(record.joinKey, message.joinKey) ||
      this.deps.host.suspended()
    )
      return
    record.retry?.abort()
    record.lastEpoch = wakeEpoch
    record.wake = new HiddenWake(this.deps, record.source, message, record.teardown)
  }

  private reject({ sleepId, wakeEpoch }: WakeIdentity): void {
    const record = this.byId.get(sleepId)
    if (!record?.wake || record.retiring || record.lastEpoch !== wakeEpoch) return
    const attempt = record.wake
    record.wake = undefined
    const rollback = attempt.reject()
    record.teardown = Promise.all([record.teardown, rollback]).then(([identity]) => identity)
    this.watchFence(record)
    if (!attempt.events.failed) return
    const retry = (record.retry = new AbortController())
    const { gate } = this.deps.admissions
    const failure = record.failures++
    void record.teardown
      .then(async () => {
        await gate.waitForRetry(attempt.epoch, failure, retry.signal)
        if (gate.externalCapacityEpoch !== attempt.epoch) record.failures = 0
        if (!retry.signal.aborted) this.request(record.joinKey.pid)
      })
      .catch((error) => {
        if (!retry.signal.aborted) this.deps.host.report(error)
      })
  }

  private adopt({ sleepId, wakeEpoch }: WakeIdentity): void {
    const record = this.byId.get(sleepId)
    if (!record?.wake?.events.canAdopt || record.lastEpoch !== wakeEpoch || record.retiring) return
    this.remove(record)
    record.wake.adopt()
  }

  private remove(record: Sleeper): void {
    this.byId.delete(record.sleepId)
    this.sleepers.delete(record.joinKey.pid)
    record.retry?.abort()
    record.source.snapshot.memory = undefined
  }

  private terminate(key: SleepJoinKey, outcome: ProcessExit): void {
    this.receipts.close(key)
    const record = this.sleepers.get(key.pid)
    const child = this.deps.children.get(key.pid)
    if (record && !sameJoin(record.joinKey, key)) return
    if (
      !record &&
      (child?.ownerImage !== key.sourceImageKey || child.generation !== key.generation)
    )
      return
    const context = record?.source.context ?? child!.context
    if (record) void this.quiesce(key.pid)?.catch((error) => this.deps.host.report(error))
    if (outcome.kind === ProcessExitKind.SIGNALED) context.defaultSignal(outcome.code)
    else context.exit(outcome.code)
  }

  has(pid: number): boolean {
    return this.sleepers.has(pid)
  }

  *roots(): IterableIterator<number> {
    for (const record of this.sleepers.values()) yield record.source.identity.rootPid
  }

  pids(): IterableIterator<number> {
    return this.sleepers.keys()
  }

  request(pid: number): boolean {
    const record = this.sleepers.get(pid)
    if (!record) return false
    if (!record.retiring && !record.wake && !this.deps.host.suspended())
      this.deps.send({ type: OwnerControlType.WAKE_REQUEST, sleepId: record.sleepId })
    return true
  }

  expose(): void {
    if (this.disabled) return
    this.disabled = true
    this.deps.send({ type: OwnerControlType.SLEEP_DISABLE })
    for (const child of this.deps.children.values()) {
      if (child.sleep) this.deps.admissions.gate.untrack(child.sleep.control)
    }
    for (const pid of this.pids()) this.request(pid)
  }

  quiesce(pid: number): Promise<void> | undefined {
    const record = this.sleepers.get(pid)
    if (!record) return
    return (record.retiring ??= this.drain(record))
  }

  private async drain(record: Sleeper): Promise<void> {
    record.retry?.abort()
    record.source.snapshot.memory = undefined
    const results = await Promise.allSettled([record.teardown, record.wake?.reject()])
    await this.deps.filesystem.exitSpawned!(record.contextKey)
    await this.deps.joinExec(record.source.transport)
    record.stopFailure = results.find((result) => result.status === "rejected")
    this.deps.host.collect(record.joinKey.pid)
  }

  stop(pid: number): Promise<void> | undefined {
    const record = this.sleepers.get(pid)
    if (!record) return
    if (record.stop) return record.stop
    this.deps.host.closeObservation(pid)
    const stopped = this.quiesce(pid)!.then(() => this.retireStopped(pid, record))
    this.deps.stopped(pid, stopped)
    return (record.stop = stopped.then(() => this.deps.host.finalizeProcess(pid)))
  }

  private retireStopped(pid: number, record: Sleeper): void {
    if (record.stopFailure) {
      const { reason } = record.stopFailure
      this.deps.host.failObservation(pid, reason)
      throw reason
    }
    this.remove(record)
    record.source.options.cleanup?.()
  }

  dispose(): Promise<void> | undefined {
    this.receipts.clear()
    this.deps.admissions.dispose()
    if (!this.sleepers.size) return
    const drains = Array.from(this.pids(), (pid) => this.quiesce(pid)!)
    return Promise.allSettled(drains).then(() => {})
  }
}
