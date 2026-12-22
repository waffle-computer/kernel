import { ParkLaneWord, parkLaneStopAck, PermitState } from "../../../core/control/park-lane.js"
import { SleepControl, type SleepJoinKey, type SleepWait } from "../../../core/control/sleep.js"
import { isRevoked } from "../../../core/filesystem-section.js"
import { workerCompletionMessage } from "../../../browser/worker/completion.js"
import {
  CapturedMemoryKind,
  type RuntimeWorkerHost,
  type RuntimeWorkerRequest,
} from "../../../browser/worker/contracts.js"
import { createJobStopController } from "../../../browser/worker/job-stop.js"
import { WorkerMessageType } from "../../../browser/worker/message-types.js"
import { buildCompletionContext, completeSelectedOutcome } from "../../../proc/client/completion.js"
import { isOwnerFaulted } from "../../../proc/control.js"
import { epochAdmits, MAIN_THREAD_ID } from "../../../proc/directory/arbiter.js"
import { claimThreadOutcome, markStarted, readOutcome } from "../../../proc/outcome.js"
import {
  decodeSleepJoinKey,
  encodeSleepReserve,
  writeSleepFinish,
} from "../../../proc/owner/continuation/sleep-codec.js"
import { ownerLaneTurns } from "../../../proc/owner/client-lane.js"
import type { OwnerRequestLane } from "../../../proc/owner/lane.js"
import {
  wakeWorkerProcess,
  workerProcessState,
  type WorkerProcessClientOptions,
} from "../../../proc/owner/worker-transport.js"
import { signalPending } from "../../../proc/signals.js"
import { TTY_JOB_CONTROL_RETRY } from "../../../proc/tty/table.js"
import { ProcessExitKind, type ProcessExit } from "../../../proc/types.js"
import { VfsRuntimeClient } from "../../../vfs/runtime-bridge.js"
import type { HiddenWake } from "../../../browser/worker/sleep/wake.js"
import { SNAPSHOT_CURSOR } from "./program-memory.js"

/** The process ended, or the page took this image away. Nothing of the program runs again here. */
export class ImageEnded extends Error {
  override readonly name = "ImageEnded"
}

/** A signal the program catches ended the call. */
export class Interrupted extends Error {
  override readonly name = "Interrupted"
}

/** The call left its wait so that the program can sleep. */
export class Withdrawn extends Error {
  override readonly name = "Withdrawn"
  constructor(readonly token: number) {
    super("The wait makes way for a sleep")
  }
}

export interface Reply {
  readonly result: number
  readonly payload: Uint8Array
}

/** A wait during which the program may be put to sleep. */
interface IdleWait {
  readonly control: SleepControl
  readonly idleMs: number
}

interface WaitOptions {
  readonly word?: Int32Array
  /** How long the wait may still take. */
  readonly left?: () => number
}

const RETRY = "retry"
/** The simulated program uses none that it could measure. */
const NO_CPU_TIME = 0

type Post = RuntimeWorkerHost["postMessage"]

/**
 * What the Worker of a program does around its code: `browser/worker.ts`, `browser/worker/restore.ts`
 * and the client half of the owner's lane, over the same shared memory and with the same messages.
 * Those block in `Atomics.wait`, which a simulated Worker cannot, so every wait here is asynchronous.
 */
export class ProgramImage {
  readonly row
  readonly park: Int32Array
  readonly fs: VfsRuntimeClient
  private readonly lane: OwnerRequestLane
  private readonly stop
  private eligiblePosted = false

  constructor(
    readonly request: RuntimeWorkerRequest,
    private readonly post: Post,
  ) {
    const { runtimeProcess, processOwner, parkLane } = request
    if (!runtimeProcess || !processOwner || !parkLane) throw new Error("The program has no process")
    this.park = new Int32Array(parkLane, 0, ParkLaneWord.WAIT)
    this.lane = ownerLaneTurns(processOwner).lane
    this.row = workerProcessState(runtimeProcess)
    this.fs = new VfsRuntimeClient(request.filesystem, this.park)
    this.stop = createJobStopController(
      processOwner.doorbell,
      () => true,
      () => this.checkAlive(),
      processOwner.kick,
    )
    this.stop.bind(this.row.signals.jobStop, parkLaneStopAck(parkLane), this.row.wake, this.park)
  }

  /** The kernel numbers of the descriptors the program has. */
  descriptors(): readonly number[] {
    return this.fs.client.listSlots()
  }

  /** Wait until the owner lets a new program start. */
  async start(): Promise<void> {
    this.post({ type: WorkerMessageType.PHASE, name: "worker-start", duration: 0 })
    this.checkAlive()
    if (!(await this.permitted())) throw new ImageEnded("The owner refused the start")
    const { runtimeProcess } = this.request
    const { signals, imageAdmission } = this.row
    if (!epochAdmits(signals.arbiter, imageAdmission, runtimeProcess!.generation))
      throw new ImageEnded("The process ended before the start")
    if (markStarted(signals.outcome)) wakeWorkerProcess(runtimeProcess!)
    this.checkAlive()
  }

  /** Tell the page that this image can go on, and wait until the owner makes it the program's. */
  async resume(wake: HiddenWake): Promise<void> {
    wake.validate(this.request)
    this.checkAlive()
    this.post({ type: WorkerMessageType.PHASE, name: "worker-start", duration: 0 })
    await this.until(() => {
      this.checkAlive()
      return this.fs.client.diagnosticAdmitted() || undefined
    })
    if (Atomics.load(this.park, ParkLaneWord.PERMIT) !== PermitState.PENDING)
      throw new Error("The wake is over")
    this.post({ type: WorkerMessageType.WAKE_READY, wake: wake.source.wake })
    if (!(await this.permitted())) throw new Error("The wake was refused")
    wake.grant()
  }

  /** One request to the owner, repeated after every stop of the job. */
  async ask(body: Uint8Array, interruptible: boolean, idle?: IdleWait): Promise<Reply> {
    for (;;) {
      this.checkAlive()
      if (interruptible) await this.whileStopped()
      const reply = await this.turn(this.lane.publish(body), interruptible, idle)
      if (reply !== RETRY && reply.result !== TTY_JOB_CONTROL_RETRY) return reply
      await this.whileStopped()
      if (signalPending(this.row.signals)) throw new Interrupted("A signal ended the wait")
    }
  }

  get isStopped(): boolean {
    return this.stop.isStopped()
  }

  /** Park for as long as the job is stopped, and tell the owner so. */
  async whileStopped(): Promise<void> {
    await this.until(() => {
      this.checkAlive()
      this.stop.acknowledgeDrain()
      return this.stop.isStopped() ? undefined : true
    })
  }

  /** Hand `memory` to the page and leave this Worker. False when the program has to stay awake. */
  async sleep(wait: SleepWait, token: number, memory: ArrayBuffer): Promise<boolean> {
    this.control?.clear(token)
    await this.whileStopped()
    const id = this.lane.publish(encodeSleepReserve(wait))
    if ((await this.answer(id, true)) < 0) return this.stayAwake(token)
    const joinKey: SleepJoinKey = decodeSleepJoinKey(this.lane.reply(id))
    this.lane.reserveFinish(id)
    await this.whileStopped()
    const { byteLength } = memory
    const captured = { kind: CapturedMemoryKind.DENSE, totalBytes: byteLength, data: memory }
    const snapshot = { ...SNAPSHOT_CURSOR, id, rooted: true, memory: captured }
    this.post({ type: WorkerMessageType.SLEEP_CAPTURE, joinKey, snapshot })
    const length = writeSleepFinish(this.lane.scratch, this.lane.scratchView, id, 0, NO_CPU_TIME)
    const finished = await this.answer(this.lane.publishFinish(id, length), false)
    if (finished !== 0) return this.stayAwake(token)
    this.detach()
    this.post({ type: WorkerMessageType.SLEEP_EXITED })
    return true
  }

  get control(): SleepControl | undefined {
    const { sleepControl } = this.request
    return sleepControl && new SleepControl(sleepControl)
  }

  /** The program returned from `main`, or `undefined`: somebody else ended it. */
  finish(code: number | undefined): void {
    const { runtimeProcess } = this.request
    const { outcome } = this.row.signals
    const settled = readOutcome(outcome)
    const winner = settled ?? this.claim(code)
    if (!winner) return
    this.fs.dispose()
    const options = { transport: runtimeProcess, postMessage: this.post }
    const context = buildCompletionContext(options as WorkerProcessClientOptions, this.row)
    completeSelectedOutcome(context, winner, () => {})
    this.post(
      workerCompletionMessage({ code: code ?? 0 }, winner, {
        legacy: false,
        settled: settled !== null,
        runtime: true,
        startupFailure: false,
        replacementFailure: false,
        sleep: "atomics",
        cleanupErrors: [],
      }),
    )
  }

  /** Let go of the filesystem and the owner without ending the process. */
  detach(): void {
    this.fs.client.close()
    this.request.processOwner?.kick?.close()
  }

  private claim(code: number | undefined): ProcessExit | undefined {
    if (code === undefined) return undefined
    const { signals } = this.row
    const exit = { kind: ProcessExitKind.EXITED, code }
    const winner = claimThreadOutcome(signals.outcome, exit, MAIN_THREAD_ID)
    wakeWorkerProcess(this.request.runtimeProcess!)
    return winner
  }

  private stayAwake(token: number): false {
    this.post({ type: WorkerMessageType.SLEEP_REFUSED, token })
    return false
  }

  checkAlive(): void {
    if (isOwnerFaulted(this.request.processOwner!.fault)) throw new ImageEnded("The owner is gone")
    if (readOutcome(this.row.signals.outcome)) throw new ImageEnded("The process ended")
    if (isRevoked(this.request.filesystem)) throw new ImageEnded("The page revoked the image")
  }

  private permitted(): Promise<boolean> {
    return this.until(() => {
      const permit = Atomics.load(this.park, ParkLaneWord.PERMIT)
      if (permit === PermitState.GRANTED) return true
      if (permit === PermitState.REVOKED) return false
      this.checkAlive()
      return undefined
    })
  }

  /** The owner's answer to a step of a sleep. */
  private async answer(id: number, stops: boolean): Promise<number> {
    const result = await this.until(() => {
      const answered = this.lane.result(id)
      if (answered === undefined) this.checkAlive()
      return answered
    })
    if (stops) await this.whileStopped()
    return result
  }

  /** `pollTtyLaneLoop` of `proc/tty/client.ts`. */
  private async turn(
    id: number,
    interruptible: boolean,
    idle: IdleWait | undefined,
  ): Promise<Reply | typeof RETRY> {
    const since = performance.now()
    if (idle) this.advertise(idle.control, since)
    const left = () => (idle ? since + idle.idleMs - performance.now() : Infinity)
    try {
      return await this.until(
        () => {
          const result = this.lane.result(id)
          if (result !== undefined) return { result, payload: this.lane.reply(id) }
          this.checkAlive()
          if (interruptible && this.stop.isStopped())
            return this.lane.cancelParked(id) ? RETRY : undefined
          if (interruptible && signalPending(this.row.signals) && this.lane.cancel(id))
            throw new Interrupted("A signal ended the wait")
          const token = idle?.control.requested() ?? 0
          const tired = idle !== undefined && (token !== 0 || left() <= 0)
          if (tired && this.lane.cancelParked(id)) throw new Withdrawn(token)
          return undefined
        },
        { left },
      )
    } finally {
      idle?.control.disarm()
    }
  }

  private advertise(control: SleepControl, since: number): void {
    control.advertise(BigInt(Math.floor(since)))
    if (this.eligiblePosted) return
    this.eligiblePosted = true
    this.post({ type: WorkerMessageType.SLEEP_ELIGIBLE })
  }

  /** Ask `ready` whenever `word` moves, until it answers. That is the image's park word. */
  async until<T>(
    ready: () => T | undefined,
    { word = this.park, left = () => Infinity }: WaitOptions = {},
  ): Promise<T> {
    for (;;) {
      const sequence = Atomics.load(word, 0)
      const answer = ready()
      if (answer !== undefined) return answer
      const remaining = left()
      // A wait that could not be withdrawn has an answer on its way.
      const timeout = remaining > 0 && remaining < Infinity ? remaining : undefined
      await Atomics.waitAsync(word, 0, sequence, timeout).value
    }
  }
}
