import { descriptorSlotDescId } from "../../core/descriptor-binding.js"
import type { KeptDescription } from "../../core/descriptor-adopt.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { allocateSharedControl } from "../../memory/allocator.js"
import { EAGAIN, ENOMEM, ENOSYS, SUCCESS } from "../../core/control/errno.js"
import { forgetHandlerError, leavesImport } from "../../core/control/handler-error.js"
import {
  SleepControl,
  SleepWaitKind,
  type SleepHooks,
  type SleepJoinKey,
  type SleepWait,
} from "../../core/control/sleep.js"
import { ContinuationAbi } from "../../interrupt/continuation-abi.js"
import { hasSleepHooks, defaultIdleTimeoutMs } from "../sleep-profile.js"
import { WasmSleepImport } from "../../memory/wasm-format.js"
import { commandExecTransfer } from "../../proc/command-transfer.js"
import { controlLoad } from "../../proc/control.js"
import {
  arrayAppend,
  isFailedAllocation,
  isInstance,
  isSharedArrayBuffer,
  SetConstructor,
  setAdd,
  setHas,
  sharedArrayBufferGrowable,
  wasmMemoryBuffer,
} from "../../proc/intrinsics.js"
import { ProcessError } from "../../proc/types.js"
import { ForkError, type LiveBindings, type Runner } from "./continuation-types.js"
import type { RuntimeWorkerHost, RuntimeWorkerRequest, SleepRestoreSource } from "./contracts.js"
import { privateSleepImage } from "./wake.js"
import { WorkerMessageType } from "./message-types.js"

// One load brings all that a Worker needs to sleep and to wake.
export { createSleepImports } from "../../proc/abi/sleep.js"
export { HiddenWake } from "./wake.js"

const MAX_SLEEP_CHUNKS = 4
const NO_EXEC = 0
const NO_PRESSURE = 0
const Phase = {
  YIELDED: "yielded",
  RESERVED: "reserved",
  REPLAY: "replay",
  RETRY: "retry",
} as const

interface Pending {
  readonly wait: SleepWait
  readonly token: number
  readonly sleepId?: number
  refused: boolean
  phase: (typeof Phase)[keyof typeof Phase]
}

interface SleepHost {
  readonly request: RuntimeWorkerRequest
  readonly post: RuntimeWorkerHost["postMessage"]
  outerWait(): boolean
  prepareCompanion(): number
  clearLazySlots(): void
  fail(message: string): never
}

/** A yielded import owns one critical section through reserve, replay and the libc retry. */
export class WorkerSleep implements SleepHooks {
  readonly control: SleepControl
  readonly idleSleepTimeoutMs: number
  private readonly handoff
  private hinted = false
  private live?: LiveBindings
  private image?: Runner
  private waitKind?: SleepWait["kind"]
  private pending?: Pending
  private reservation?: SleepJoinKey

  static create(host: SleepHost): WorkerSleep | undefined {
    const req = host.request
    if (!req.sleepControl || !req.runtimeProcess || !req.processOwner || !req.parkLane) return
    if (!privateSleepImage(req) || !hasSleepHooks(req.module)) return
    if (sharedArrayBufferGrowable(req.sleepControl)) return
    return new WorkerSleep(host, req.sleepControl)
  }

  private constructor(
    private readonly host: SleepHost,
    buffer: SharedArrayBuffer,
  ) {
    const { request } = host
    this.control = new SleepControl(buffer)
    this.handoff = commandExecTransfer(request.runtimeProcess!)
    this.idleSleepTimeoutMs =
      request.idleSleepTimeoutMs ?? defaultIdleTimeoutMs(request.controlGrant.kind === "bounded")
  }

  bind(image: Runner, live: LiveBindings, source?: SleepRestoreSource): void {
    if (
      typeof image.prepareSleep !== "function" ||
      isSharedArrayBuffer(wasmMemoryBuffer(image.memory))
    ) {
      if (source) this.host.fail(ForkError.Closed)
      return
    }
    this.live = live
    this.image = image
    if (source) {
      this.pending = {
        phase: Phase.RETRY,
        wait: source.wait,
        sleepId: source.wake.sleepId,
        token: NO_PRESSURE,
        refused: false,
      }
    }
  }

  get joinKey(): SleepJoinKey | undefined {
    return this.reservation
  }

  get waiting(): boolean {
    return this.pending !== undefined
  }

  get replaying(): boolean {
    return this.pending?.phase === Phase.REPLAY
  }

  /** Sampled only on the outermost import, before incrementing the command's depth. */
  enterWait(name: string): void {
    this.waitKind = name === WasmSleepImport.READ ? SleepWaitKind.READ : SleepWaitKind.POLL
    const pending = this.pending
    if (!pending) return
    if (pending.phase !== Phase.RETRY || pending.wait.kind !== this.waitKind)
      this.host.fail(ForkError.Closed)
  }

  leaveWait(): void {
    this.waitKind = undefined
  }

  private available(live: LiveBindings): boolean {
    if (live.dispatcher.dispatching || !live.canSleep?.()) return false
    return !this.handoff || controlLoad(this.handoff, 0) === NO_EXEC
  }

  eligible(): boolean {
    if (!this.waitKind || !this.host.outerWait() || this.pending || !this.live) return false
    return !this.live.dispatcher.isInCriticalSection && this.available(this.live)
  }

  advertise(): void {
    if (this.hinted) return
    this.hinted = true
    this.host.post({ type: WorkerMessageType.SLEEP_ELIGIBLE })
  }

  yield(wait: SleepWait, token: number): void {
    if (!this.eligible() || wait.kind !== this.waitKind) this.host.fail(ForkError.Protocol)
    this.pending = { phase: Phase.YIELDED, wait, token, refused: false }
    this.live!.dispatcher.enterCritical()
  }

  retry(): Pending | undefined {
    const pending = this.pending
    if (!pending) return
    if (
      !this.host.outerWait() ||
      pending.phase !== Phase.RETRY ||
      pending.wait.kind !== this.waitKind
    )
      this.host.fail(ForkError.Closed)
    this.pending = undefined
    this.live!.dispatcher.exitCritical()
    // The main CPU slot is bound by the owner at grant. Start it on the first live import.
    if (pending.sleepId !== undefined) this.live!.startWakeClock?.()
    return pending
  }

  private refuse(pending: Pending, result: number): number {
    this.host.clearLazySlots()
    pending.phase = Phase.RETRY
    pending.refused = true
    this.host.post({ type: WorkerMessageType.SLEEP_REFUSED, token: pending.token })
    return result
  }

  reserve(arena: number, length: number): number {
    const pending = this.pending
    if (!pending) return -ENOSYS
    if (pending.phase !== Phase.YIELDED) return this.host.fail(ForkError.Protocol)
    const live = this.live!
    forgetHandlerError()
    live.checkActive()
    if (!live.dispatcher.forkDeferred || !this.available(live) || live.client.hasLiveSibling())
      return this.refuse(pending, -EAGAIN)
    const image = this.image!
    if (image.state() !== ContinuationAbi.modes.NORMAL) return this.host.fail(ForkError.Protocol)
    const prepared = image.prepareSleep!(arena, length, MAX_SLEEP_CHUNKS)
    if (prepared !== SUCCESS) return this.refuse(pending, prepared)
    const errno = this.host.prepareCompanion()
    if (errno !== SUCCESS) return this.refuse(pending, -errno)
    let result: SleepJoinKey | number
    try {
      result = live.client.sleepReserve(pending.wait)
    } catch (error) {
      this.host.clearLazySlots()
      live.checkActive()
      if (leavesImport(error)) throw error
      if (isInstance(error, ProcessError)) return this.refuse(pending, -error.errno)
      if (isFailedAllocation(error)) return this.refuse(pending, -ENOMEM)
      throw error
    }
    if (typeof result === "number") return this.refuse(pending, result)
    this.reservation = result
    pending.phase = Phase.RESERVED
    return SUCCESS
  }

  /** The cells and flags of the terminals and devices this image holds, for the one that wakes. */
  describe(): KeptDescription[] {
    const kept: KeptDescription[] = []
    const seen = new SetConstructor<number>()
    const entries = this.live!.wasi.descriptors.snapshotAll()
    for (let index = 0; index < entries.length; index++) {
      const { descriptor } = entries[index]!
      const { resource } = descriptor
      if (resource.kind !== NodeKinds.TERMINAL && resource.kind !== NodeKinds.DEVICE) continue
      const id = descriptorSlotDescId(descriptor)
      if (id === undefined || setHas(seen, id)) continue
      setAdd(seen, id)
      const endpoint = resource.kernelEndpoint
      const cell = endpoint?.ttyFlags ?? endpoint?.shareCursor?.(allocateSharedControl)
      arrayAppend(kept, { id, ...(cell ? { cell } : {}), fdflags: resource.fdflags ?? 0 })
    }
    return kept
  }

  abort(): void {
    this.pending!.phase = Phase.REPLAY
  }

  resume(): number {
    if (!this.replaying || this.image!.state() !== ContinuationAbi.modes.NORMAL)
      return this.host.fail(ForkError.Closed)
    this.reservation = undefined
    return this.refuse(this.pending!, SUCCESS)
  }
}
