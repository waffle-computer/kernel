import { EAGAIN } from "../../../core/control/errno.js"
import type { SleepJoinKey, SleepWait } from "../../../core/control/sleep.js"
import { directoryReaperPid, directoryState, wakeDirectory } from "../../directory.js"
import { cpuAccount, handOverThreadCpuTime } from "../../directory/cpu-time.js"
import { epochAdmits } from "../../directory/arbiter.js"
import { isBootAdmissionOpen } from "../../directory/boot-state.js"
import { directoryRow } from "../../directory/admission.js"
import { readOutcome } from "../../outcome.js"
import { signalPending, wakeParkWord } from "../../signals.js"
import { OwnerControlType as Control, OwnerPageType as Page } from "../message-types.js"
import type { SleepControlMessage } from "../service-messages.js"
import { ContinuationKind, type OwnerImage, type OwnerRoot } from "../spawn.js"
import { isLogicalProcessStopped } from "../stop.js"
import { encodeSleepJoinKey, type DecodedSleepOwnerRequest } from "./sleep-codec.js"
import { SleepEpochs, type WakeHost } from "./sleep-epochs.js"

const CAPTURE_TIMEOUT_MS = 30_000
const Stage = { CHECKING: "checking", JOINING: "joining", CAPTURE: "capture" } as const
interface Attempt {
  readonly image: OwnerImage
  readonly joinKey: SleepJoinKey
  readonly wait: SleepWait
  stage: (typeof Stage)[keyof typeof Stage]
  stored: boolean
  finish?: { readonly id: number; readonly threadCpuMicros: number }
  cancel?: () => void
}

type SleepFinish = Extract<DecodedSleepOwnerRequest, { readonly attemptId: number }>

interface SleepHost extends WakeHost {
  check(image: OwnerImage): Promise<boolean>
  armDeadline?(expire: () => void): () => void
}

function deadline(expire: () => void) {
  const timer = setTimeout(expire, CAPTURE_TIMEOUT_MS)
  return () => clearTimeout(timer)
}

function replySleep(image: OwnerImage, id: number, result: number, payload?: Uint8Array) {
  image.lane.complete(id, result, payload)
  wakeDirectory(image.handle.directory)
  if (image.park) wakeParkWord(image.park)
}

function eligible(image: OwnerImage, wait: SleepWait): boolean {
  const { root, handle, generation } = image
  if (
    image.retired ||
    image.exited ||
    !image.park ||
    image.hostCommand ||
    image.continuation !== ContinuationKind.PRIVATE ||
    image.holder !== image.key
  )
    return false
  if (
    image.activeChildContext ||
    image.forkReservation ||
    root.threads?.hasSiblings(image.key) ||
    !isBootAdmissionOpen(root) ||
    handle.pid === directoryReaperPid(root.directory) ||
    isLogicalProcessStopped(root, handle.pid)
  )
    return false
  const row = directoryState(handle)
  return (
    epochAdmits(row.signals.arbiter, row.imageAdmission, generation) &&
    !readOutcome(row.signals.outcome) &&
    !signalPending(row.signals) &&
    root.ttys.canSleep(image.holder, wait, handle)
  )
}

function matches(a: SleepJoinKey, b: SleepJoinKey) {
  return (
    a.attemptId === b.attemptId &&
    a.generation === b.generation &&
    a.pid === b.pid &&
    a.sourceImageKey === b.sourceImageKey
  )
}

/** The lane is held across the preflight and the page acknowledgement. Capture completion
 * and the snapshot receipt may arrive in either order, but neither alone commits sleep. */
export class OwnerSleep {
  readonly epochs: SleepEpochs
  private readonly pending = new Map<number, Attempt>()
  private disabled = false
  constructor(private readonly host: SleepHost) {
    this.epochs = new SleepEpochs(host)
  }

  async reserve(image: OwnerImage, id: number, wait: SleepWait) {
    if (this.disabled || this.pending.has(image.key) || !eligible(image, wait))
      return replySleep(image, id, -EAGAIN)
    const joinKey = {
      sourceImageKey: image.key,
      pid: image.handle.pid,
      generation: image.generation,
      attemptId: id,
    }
    const attempt: Attempt = { image, joinKey, wait, stage: Stage.CHECKING, stored: false }
    this.pending.set(image.key, attempt)
    attempt.cancel = (this.host.armDeadline ?? deadline)(() => this.abort(attempt))
    const ok = await this.host.check(image).catch(() => false)
    if (this.pending.get(image.key) !== attempt) return
    if (!ok || !eligible(image, wait)) return this.abort(attempt)
    attempt.stage = Stage.JOINING
    if (!this.host.post({ type: Page.SLEEP_BEGIN, joinKey })) this.abort(attempt)
  }

  finish(image: OwnerImage, id: number, { attemptId, errno, threadCpuMicros }: SleepFinish) {
    const attempt = this.pending.get(image.key)
    if (!attempt || attempt.stage !== Stage.CAPTURE || attempt.joinKey.attemptId !== attemptId)
      return replySleep(image, id, -EAGAIN)
    attempt.finish = { id, threadCpuMicros }
    if (errno) return this.abort(attempt)
    this.commit(attempt)
  }

  receive(message: SleepControlMessage) {
    if (message.type === Control.SLEEP_DISABLE) return this.disable()
    if (!("joinKey" in message)) return this.epochs.receive(message)
    const { joinKey } = message
    const attempt = this.pending.get(joinKey.sourceImageKey)
    if (!attempt || !matches(attempt.joinKey, joinKey)) return
    if (message.type === Control.SLEEP_ABORT) return this.abort(attempt)
    if (message.type === Control.SLEEP_BEGIN_ACK) {
      if (attempt.stage !== Stage.JOINING) return
      if (!message.ok || !eligible(attempt.image, attempt.wait)) return this.abort(attempt)
      attempt.stage = Stage.CAPTURE
      return replySleep(attempt.image, joinKey.attemptId, 0, encodeSleepJoinKey(joinKey))
    }
    if (attempt.stage !== Stage.CAPTURE) return
    attempt.stored = true
    this.commit(attempt)
  }

  private disable() {
    this.disabled = true
    for (const attempt of this.pending.values()) this.abort(attempt)
  }

  /** A program still awake sees the loss on its own lane. */
  kernelLost() {
    this.disable()
    this.epochs.kernelLost()
  }

  private commit(attempt: Attempt) {
    if (!attempt.stored || attempt.finish === undefined) return
    const { image, joinKey, wait, finish } = attempt
    if (!eligible(image, wait)) return this.abort(attempt)
    this.close(attempt)
    // Like an exec, but to the same program: the next Worker's thread clock goes on from here.
    const { directory, slot, pid } = image.handle
    handOverThreadCpuTime(cpuAccount(directoryRow(directory, slot), pid), finish.threadCpuMicros)
    this.epochs.commit(image, joinKey, wait)
    replySleep(image, finish.id, 0)
  }

  private close(attempt: Attempt) {
    this.pending.delete(attempt.image.key)
    attempt.cancel?.()
  }

  private abort(attempt: Attempt) {
    const { image, joinKey, stage } = attempt
    if (this.pending.get(image.key) !== attempt) return
    this.close(attempt)
    if (stage !== Stage.CHECKING) this.host.post({ type: Page.SLEEP_ABORTED, joinKey })
    // Missing attempts always refuse a late finish. No tombstone or guest mapping survives.
    const id = stage === Stage.CAPTURE ? attempt.finish?.id : joinKey.attemptId
    if (id !== undefined) replySleep(image, id, -EAGAIN)
  }

  reconcile(root: OwnerRoot) {
    for (const attempt of this.pending.values())
      if (attempt.image.root === root && !eligible(attempt.image, attempt.wait)) this.abort(attempt)
    this.epochs.reconcile(root)
  }

  retire(key: number) {
    const attempt = this.pending.get(key)
    if (attempt) this.abort(attempt)
    this.epochs.retire(key)
  }

  dispose(root?: OwnerRoot) {
    for (const attempt of this.pending.values())
      if (!root || attempt.image.root === root) this.abort(attempt)
    this.epochs.dispose(root)
  }
}
