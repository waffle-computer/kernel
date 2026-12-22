import type { SleepJoinKey, SleepWait, WakeIdentity } from "../../../core/control/sleep.js"
import { directoryState, type DirectoryHandle } from "../../directory.js"
import { epochAdmits } from "../../directory/arbiter.js"
import { isBootAdmissionOpen } from "../../directory/boot-state.js"
import { readOutcome } from "../../outcome.js"
import { signalPending } from "../../signals.js"
import { ProcessExitKind, type ProcessExit } from "../../types.js"
import { OwnerControlType as Control, OwnerPageType as Page } from "../message-types.js"
import type {
  MainRegistration,
  SleepControlMessage,
  SleepPageMessage,
} from "../service-messages.js"
import type { OwnerImage, OwnerRoot } from "../spawn.js"
import { isLogicalProcessStopped, publishRunState, removeLogicalMember } from "../stop.js"
import { refuseStartPermit } from "../threads.js"
import { mainImage } from "./main-image.js"

/** How an awake program ends when its filesystem kernel is lost. */
const KERNEL_LOST_EXIT: ProcessExit = { kind: ProcessExitKind.EXITED, code: 1, status: 1 }

export interface WakeHost {
  post(message: SleepPageMessage): boolean
  listen(image: OwnerImage, message: MainRegistration): void
  unlink(key: number): void
  install(image: OwnerImage, message: MainRegistration): void
}

interface Hidden {
  readonly image: OwnerImage
  readonly message: MainRegistration
}

/** No Worker lane, park, descriptor map or diagnostic views survive the source's retirement. */
interface Sleeper {
  readonly root: OwnerRoot
  readonly handle: DirectoryHandle
  readonly contextKey: OwnerImage["contextKey"]
  readonly joinKey: SleepJoinKey
  readonly wait: SleepWait
  readonly sleepId: number
  wake?: WakeIdentity
  pending: boolean
  retry: boolean
  hidden?: Hidden
}

type WakeControl = Extract<SleepControlMessage, { wake: WakeIdentity } | { sleepId: number }>

export class SleepEpochs {
  private readonly records = new Map<number, Sleeper>()
  private readonly holders = new Map<number, Sleeper>()
  private readonly hidden = new Map<number, Sleeper>()
  private nextId = 1
  // Shared across sleep records, including a second sleep of the same filesystem context.
  private nextEpoch = 1
  constructor(private readonly host: WakeHost) {}

  commit(image: OwnerImage, joinKey: SleepJoinKey, wait: SleepWait) {
    const { root, contextKey, handle } = image
    const sleepId = this.nextId++
    const record: Sleeper = {
      root,
      contextKey,
      handle,
      joinKey,
      wait,
      sleepId,
      pending: false,
      retry: false,
    }
    this.records.set(sleepId, record)
    this.holders.set(image.holder, record)
    root.jobControl.sleepingEpochs.set(handle.pid, image.generation)
    publishRunState(root, handle.pid)
    this.host.post({ type: Page.SLEEP_COMMITTED, joinKey, sleepId })
    root.ttys.armSleep(sleepId, handle, image.holder, wait, () => this.request(record))
  }

  holds(root: OwnerRoot, holder: number) {
    return this.holders.get(holder)?.root === root
  }

  closeHold(contextKey: OwnerImage["contextKey"], endpointId: number) {
    for (const { root, joinKey, contextKey: key } of this.records.values()) {
      if (key !== contextKey) continue
      root.ttys.closeHold(joinKey.sourceImageKey, endpointId)
      return
    }
  }

  hiddenImage(key: number) {
    return this.hidden.get(key)?.hidden?.image
  }

  register(root: OwnerRoot, message: MainRegistration, wake: WakeIdentity): boolean {
    const record = this.records.get(wake.sleepId)
    if (
      !record ||
      record.root !== root ||
      record.hidden ||
      record.wake?.wakeEpoch !== wake.wakeEpoch ||
      record.contextKey !== message.contextKey ||
      record.joinKey.generation !== message.generation ||
      record.handle.pid !== message.pid ||
      record.handle.slot !== message.slot
    )
      return false
    if (
      !message.parkLane ||
      !message.continuation ||
      message.copyControl ||
      message.restore ||
      message.hostCommand ||
      message.ttyTransfers?.length ||
      this.hidden.has(message.key) ||
      isLogicalProcessStopped(root, message.pid)
    )
      return false
    const image = {
      ...mainImage(root, message),
      holder: record.joinKey.sourceImageKey,
      handle: record.handle,
    }
    record.hidden = { image, message }
    this.hidden.set(message.key, record)
    this.host.listen(image, message)
    return true
  }

  receive(message: WakeControl) {
    if (message.type === Control.WAKE_REQUEST) {
      const record = this.records.get(message.sleepId)
      if (!record) return
      record.retry = false
      return this.request(record)
    }
    const { wake } = message
    const record = this.records.get(wake.sleepId)
    if (!record || record.wake?.wakeEpoch !== wake.wakeEpoch) return
    if (message.type === Control.WAKE_FAILED) return this.reject(record, true)
    this.recheck(record)
    if (record.wake?.wakeEpoch !== wake.wakeEpoch) return
    const { root, hidden, joinKey, sleepId } = record
    if (!hidden || !isBootAdmissionOpen(root)) return this.reject(record, true)
    const { image, message: registration } = hidden
    root.ttys.adoptSleep(sleepId, joinKey.sourceImageKey, image.key)
    this.hidden.delete(image.key)
    this.remove(record)
    this.host.install({ ...image, holder: image.key }, registration)
    this.host.post({ type: Page.WAKE_COMMITTED, wake })
  }

  private request(record: Sleeper) {
    if (!this.records.has(record.sleepId)) return
    record.pending = true
    this.recheck(record)
  }

  private recheck(record: Sleeper) {
    const { root, handle, joinKey, sleepId, wait } = record
    const row = directoryState(handle)
    const outcome = readOutcome(row.signals.outcome)
    if (outcome) return this.terminate(record, outcome)
    if (isLogicalProcessStopped(root, handle.pid)) {
      if (record.wake) this.reject(record, false)
      return
    }
    if (record.wake || record.retry || !isBootAdmissionOpen(root)) return
    if (!record.pending && !signalPending(row.signals)) return
    if (!epochAdmits(row.signals.arbiter, row.imageAdmission, joinKey.generation)) return
    root.ttys.wakeSleep(sleepId)
    const wake = { sleepId, wakeEpoch: this.nextEpoch++ }
    record.wake = wake
    record.pending = true
    this.host.post({ type: Page.WAKE_REQUEST, joinKey, wake, wait })
  }

  private unlink(record: Sleeper) {
    const hidden = record.hidden
    if (!hidden) return
    record.hidden = undefined
    this.hidden.delete(hidden.image.key)
    refuseStartPermit(hidden.message.parkLane)
    this.host.unlink(hidden.image.key)
  }

  private reject(record: Sleeper, retry: boolean) {
    const wake = record.wake
    if (!wake) return
    this.unlink(record)
    record.wake = undefined
    record.retry = retry
    this.host.post({ type: Page.WAKE_REJECTED, wake })
  }

  private remove(record: Sleeper) {
    this.records.delete(record.sleepId)
    this.holders.delete(record.joinKey.sourceImageKey)
    record.root.jobControl.sleepingEpochs.delete(record.handle.pid)
    publishRunState(record.root, record.handle.pid)
  }

  private drop(record: Sleeper) {
    const { root, handle, joinKey } = record
    this.unlink(record)
    this.remove(record)
    root.ttys.cancelSleep(record.sleepId)
    root.ttys.releaseHolds(joinKey.sourceImageKey)
    if (!root.threads?.epochLive(handle.pid, joinKey.generation))
      removeLogicalMember(root, handle.pid, handle.pid, joinKey.generation)
  }

  private terminate(record: Sleeper, outcome: ProcessExit) {
    this.drop(record)
    this.host.post({ type: Page.SLEEP_TERMINATED, joinKey: record.joinKey, outcome })
  }

  /** No wake can attach to a lost kernel, and a sleeper has no lane that would tell it. */
  kernelLost() {
    for (const record of this.records.values()) {
      const outcome = readOutcome(directoryState(record.handle).signals.outcome)
      this.terminate(record, outcome ?? KERNEL_LOST_EXIT)
    }
  }

  retire(key: number) {
    const record = this.hidden.get(key)
    if (record) this.reject(record, true)
  }

  reconcile(root: OwnerRoot) {
    for (const record of this.records.values()) if (record.root === root) this.recheck(record)
  }

  dispose(root?: OwnerRoot) {
    for (const record of this.records.values()) if (!root || record.root === root) this.drop(record)
  }
}
