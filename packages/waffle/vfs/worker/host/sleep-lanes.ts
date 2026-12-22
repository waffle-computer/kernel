import { Errno, VfsErrnoError } from "../../errno.js"
import type { FsContext } from "../../kernel/process-table.js"
import { SharedSlotTableWriter } from "../../kernel/slot-table.js"
import type { ContextKey } from "../../types.js"
import type { VfsKernelDispatcher } from "../../transport/kernel-dispatcher.js"
import type { LaneSupervisor } from "../../transport/supervisor.js"
import type { WakeLaneKey, WakeLaneRequest } from "../protocol.js"

interface WakeAttachment {
  readonly wakeEpoch: number
  readonly laneId: number
  writer?: WeakRef<SharedSlotTableWriter>
}

interface SleepContext {
  wake?: WakeAttachment
  teardown?: Promise<void>
}

function checkEpoch(epoch: number): void {
  if (!Number.isSafeInteger(epoch) || epoch <= 0) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid wake epoch")
  }
}

/** The live FsContext owns every descriptor. Only the lane and its publication table move. */
export class VfsSleepLanes {
  private readonly contexts = new WeakMap<FsContext, SleepContext>()

  constructor(
    private readonly dispatcher: VfsKernelDispatcher,
    private readonly supervisor: LaneSupervisor,
    private readonly createWriter = (sab: SharedArrayBuffer) => new SharedSlotTableWriter(sab),
  ) {}

  async detach(contextKey: ContextKey, laneId: number): Promise<bigint> {
    const proc = this.dispatcher.requireSleepLane(contextKey, laneId)
    const context = this.contexts.get(proc) ?? {}
    this.contexts.set(proc, context)
    const wake = context.wake
    if (wake) proc.cancelledWakeEpoch = Math.max(proc.cancelledWakeEpoch, wake.wakeEpoch)
    await this.retire(context, proc, laneId, proc.fds.slotTable)
    return proc.incarnation
  }

  async attach(req: WakeLaneRequest): Promise<{ readonly eventNotifySlot: number }> {
    let proc: FsContext
    let context: SleepContext
    try {
      proc = this.dispatcher.processTable.requireProcess(req.contextKey, req.expectedIncarnation)
      context = this.admit(proc, req)
    } catch (error) {
      req.doorbellPort.close()
      throw error
    }
    const wake: WakeAttachment = { laneId: req.laneId, wakeEpoch: req.wakeEpoch }
    context.wake = wake
    try {
      const { view } = this.supervisor.registerExternalLane(req.laneId, req.sab)
      const writer = this.createWriter(req.slotTable)
      wake.writer = new WeakRef(writer)
      proc.fds.attachSlotTable(writer)
      const active = await this.dispatcher.attachWakeLaneSettled(view, proc, req.doorbellPort, req)
      const slot = this.dispatcher.eventNotifySlotOf(req.laneId)
      if (!active || slot === undefined || context.wake !== wake || context.teardown) {
        throw new VfsErrnoError(Errno.ECANCELED, "Wake attachment cancelled")
      }
      return { eventNotifySlot: slot }
    } catch (error) {
      req.doorbellPort.close()
      await this.rollback(req)
      throw error
    }
  }

  private admit(proc: FsContext, req: WakeLaneKey): SleepContext {
    checkEpoch(req.wakeEpoch)
    if (proc.incarnation !== req.expectedIncarnation) throw new VfsErrnoError(Errno.ESRCH)
    if (req.wakeEpoch <= proc.cancelledWakeEpoch) {
      throw new VfsErrnoError(Errno.ECANCELED, "Expired wake epoch")
    }
    const context = this.contexts.get(proc)
    if (!context || context.teardown || context.wake || proc.fds.slotTable) {
      throw new VfsErrnoError(Errno.EBUSY, "Filesystem context is not detached")
    }
    if (this.supervisor.hasLane(req.laneId)) {
      throw new VfsErrnoError(Errno.EEXIST, "Lane already attached")
    }
    return context
  }

  /** Cancellation can precede the attach, race activation, or follow a lost success reply. */
  async rollback(key: WakeLaneKey): Promise<void> {
    checkEpoch(key.wakeEpoch)
    const proc = this.dispatcher.processTable.getProcess(key.contextKey)
    if (!proc || proc.incarnation !== key.expectedIncarnation) {
      return this.dispatcher.processExitSettled(key.contextKey)
    }
    proc.cancelledWakeEpoch = Math.max(proc.cancelledWakeEpoch, key.wakeEpoch)
    const context = this.contexts.get(proc)
    const wake = context?.wake
    if (!context || !wake || wake.wakeEpoch !== key.wakeEpoch || wake.laneId !== key.laneId) return
    await this.retire(context, proc, wake.laneId, wake.writer?.deref())
  }

  private async retire(
    context: SleepContext,
    proc: FsContext,
    laneId: number,
    writer: SharedSlotTableWriter | undefined,
  ): Promise<void> {
    if (context.teardown) return context.teardown
    context.teardown = this.remove(proc, laneId, writer)
    await context.teardown
    context.wake = undefined
    context.teardown = undefined
  }

  private async remove(
    proc: FsContext,
    laneId: number,
    writer: SharedSlotTableWriter | undefined,
  ): Promise<void> {
    const drop = () => {
      if (!writer || proc.fds.slotTable !== writer) return
      if (this.dispatcher.processTable.isIncarnationAlive(proc.contextKey, proc.incarnation)) {
        proc.fds.detachSlotTable()
      }
    }
    drop()
    try {
      await this.dispatcher.detachLaneSettled(laneId)
    } finally {
      drop()
    }
  }
}
