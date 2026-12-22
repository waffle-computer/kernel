import { ExecReservation } from "../kernel/exec-successor.js"
import { SLOT_BYTES } from "../kernel/slot-table.js"
import type { RetainedDirRef } from "../engine-helpers.js"
import { Errno, VfsErrnoError } from "../errno.js"
import { ForkExitMode } from "../kernel/fork-exit-mode.js"
import type { ImageRecord } from "../kernel/image-record.js"
import { admitTask, type TaskBinding } from "../kernel/task-binding.js"
import type { FsContextTable } from "../kernel/process-table.js"
import { CHECK_SLEEP_ELIGIBLE, type AuthorityRequest } from "../transport/authority-lane.js"
import type { VfsKernelDispatcher } from "../transport/kernel-dispatcher.js"
import type { LaneSupervisor } from "../transport/supervisor.js"
import { type ContextKey, ROOT_CALLER, type CallerContext } from "../types.js"
import { KernelRequestType, type KernelWorkerRequest, type SpawnedLaneReply } from "./protocol.js"

type SpawnRequest =
  | AuthorityRequest
  | Extract<
      KernelWorkerRequest,
      {
        type:
          | typeof KernelRequestType.RETIRE_CONTEXT
          | typeof KernelRequestType.RESERVE_EXEC
          | typeof KernelRequestType.POPULATE_EXEC
          | typeof KernelRequestType.ATTACH_SPAWNED_LANE
          | typeof KernelRequestType.PUBLISH_PROCESS
          | typeof KernelRequestType.PUBLISH_IMAGE
          | typeof KernelRequestType.ATTACH_AUTHORITY_LANE
          | typeof KernelRequestType.FENCE_SPAWN_LANE
          | typeof KernelRequestType.INIT_PROCESS_CWD
          | typeof KernelRequestType.COMMIT_PROCESS_CWD
          | typeof KernelRequestType.ROLLBACK_PROCESS_CWD
      }
    >

interface PendingCwdTx {
  readonly contextKey: ContextKey
  /** Incarnation of the record the swap touched, so a stale rollback never hits a re-created context. */
  readonly incarnation: bigint
  readonly created: boolean
  readonly prevRef: RetainedDirRef | undefined
  readonly appliedGeneration: number
  /** The root's program, applied when the adoption commits and dropped when it rolls back. */
  readonly image: ImageRecord | undefined
  /** The owner task a booted root runs for, applied when the adoption commits. */
  readonly task: TaskBinding | undefined
}

/** The tag of the page's host port; every other tag names the authority lane a request came from. */
const PAGE_PORT_TAG = 0

interface SpawnKernel {
  readonly supervisor: LaneSupervisor
  readonly dispatcher: VfsKernelDispatcher
  readonly processTable: FsContextTable
}

/**
 * Spawn records, Phase 1 fork child contexts, and the process owner's authority lanes. A record
 * cloned for the page's own port carries tag 0 and is never fenced. A record cloned or fork child
 * entered on an authority lane carries that lane's id as its tag; the lane's fence seals it, joins
 * its in-flight request, restores any active fork children, and reaps pending records under it.
 */
export class SpawnHost {
  /** Clones and exits served, by where they came from: the page's host port or an authority lane. */
  readonly calls = { port: 0, lane: 0 }
  /** Lanes attached to a record a spawn or exec staged, and to one the attach created. */
  readonly attaches = { adopted: 0, created: 0 }
  private readonly pendingCwdTx = new Map<number, PendingCwdTx>()
  private nextCwdTxId = 1

  constructor(private readonly kernel: SpawnKernel) {}

  /** `tag` is `PAGE_PORT_TAG` for the page's host port, or the authority lane a request came from. */
  async handle(req: SpawnRequest, tag: number): Promise<unknown> {
    if (
      req.type === KernelRequestType.RESERVE_EXEC ||
      req.type === "spawnFds" ||
      req.type === KernelRequestType.EXIT_PROCESS ||
      req.type === "stageContext" ||
      req.type === KernelRequestType.RETIRE_CONTEXT ||
      req.type === "fenceContext" ||
      req.type === "retireStagedContext" ||
      req.type === "forkEnterChild" ||
      req.type === "forkExitChild"
    ) {
      this.count(tag)
    }
    const table = this.kernel.processTable
    switch (req.type) {
      case CHECK_SLEEP_ELIGIBLE:
        this.kernel.dispatcher.requireSleepLane(req.contextKey)
        return
      case KernelRequestType.RESERVE_EXEC:
        return table.reserveExec(req.sourceContextKey, req.childContextKey, req, tag, req.image)
      case KernelRequestType.POPULATE_EXEC: {
        const snapshot = await table.populateExec(req.contextKey)
        const initialPipeMaps = await this.kernel.dispatcher.initialPipeMaps(
          req.laneId,
          req.contextKey,
        )
        return { snapshot, initialPipeMaps }
      }
      case "spawnFds":
        return table.spawnProcess(
          req.sourceContextKey,
          req.childContextKey,
          req.fds,
          tag,
          req.task,
          req.expectedIncarnations,
          req.targets,
          req.image,
        )
      case "stageContext": {
        const { completions, ...request } = req
        const stage = { ...request, port: tag }
        return completions ? completions.start(stage) : table.stageContext(stage)
      }
      case KernelRequestType.RETIRE_CONTEXT:
        return table.retireContext(req.contextKey, req.successor)
      case "fenceContext":
        return table.retireContext(req.contextKey)
      case "retireStagedContext":
        return table.retireStagedContext(req.contextKey)
      case "forkEnterChild":
        return this.enterForkChild(req.parentLaneId, req.childContextKey, req.childTaskPid, tag)
      case "forkExitChild":
        return this.exitForkChild(req.childContextKey, req.mode)
      case KernelRequestType.EXIT_PROCESS:
        if (req.retiresChildContextKey !== undefined) {
          await this.exitForkChild(req.retiresChildContextKey, ForkExitMode.EXIT)
        }
        return table.exitProcess(req.contextKey)
      case KernelRequestType.ATTACH_SPAWNED_LANE:
        return this.attach(req)
      case KernelRequestType.PUBLISH_PROCESS:
        return table.publishProcess(req.contextKey)
      case KernelRequestType.PUBLISH_IMAGE:
        return table.publishImage(req.contextKey, req.argv, req.exePath)
      case KernelRequestType.ATTACH_AUTHORITY_LANE:
        return this.attachAuthority(req.laneId, req.sab, req.doorbellPort)
      case KernelRequestType.FENCE_SPAWN_LANE:
        return this.fenceSpawnLane(req.laneId)
      case KernelRequestType.INIT_PROCESS_CWD:
        return this.initProcessCwd(req)
      case KernelRequestType.COMMIT_PROCESS_CWD:
        return this.commitProcessCwd(req.txId)
      case KernelRequestType.ROLLBACK_PROCESS_CWD:
        return this.rollbackProcessCwd(req.txId)
    }
  }

  /** Release any unsettled transactional cwd snapshots during kernel teardown. */
  async releasePendingCwdTx(): Promise<void> {
    const txs = Array.from(this.pendingCwdTx.values())
    this.pendingCwdTx.clear()
    for (const tx of txs) {
      await this.kernel.processTable.releaseCwdSnapshot(tx.prevRef)
    }
  }

  private async initProcessCwd(
    req: Extract<SpawnRequest, { type: typeof KernelRequestType.INIT_PROCESS_CWD }>,
  ): Promise<number> {
    const { processTable, dispatcher } = this.kernel
    const { contextKey } = req
    processTable.admitImage(req.image)
    const task = admitTask(req.task)
    const caller: CallerContext = { ...(req.caller ?? ROOT_CALLER), contextKey }
    const existing = processTable.getProcess(contextKey)
    if (existing && task) processTable.assertTaskBindable(existing, task)
    const created = !existing
    const createdProc = created ? processTable.createProcess({ contextKey, caller }) : undefined
    let swapped: {
      readonly incarnation: bigint
      readonly previousRef: RetainedDirRef | undefined
      readonly appliedGeneration: number
    }
    try {
      swapped =
        req.cwd === "/"
          ? processTable.swapCwdToRoot(contextKey)
          : await processTable.swapCwd(contextKey, req.cwd)
    } catch (err) {
      if (createdProc && !dispatcher.hasAttachedLaneForContext(contextKey)) {
        await processTable.discardUnattachedProcess(contextKey, createdProc.incarnation, 0)
      }
      throw err
    }
    const txId = this.nextCwdTxId++
    this.pendingCwdTx.set(txId, {
      contextKey,
      incarnation: swapped.incarnation,
      created,
      prevRef: swapped.previousRef,
      appliedGeneration: swapped.appliedGeneration,
      image: req.image,
      task,
    })
    return txId
  }

  private async commitProcessCwd(txId: number): Promise<void> {
    const tx = this.pendingCwdTx.get(txId)
    if (!tx) return
    if (tx.task) this.kernel.processTable.bindTask(tx.contextKey, tx.incarnation, tx.task)
    this.pendingCwdTx.delete(txId)
    if (tx.image) this.kernel.processTable.requestImage(tx.contextKey, tx.image)
    await this.kernel.processTable.releaseCwdSnapshot(tx.prevRef)
  }

  private async rollbackProcessCwd(txId: number): Promise<void> {
    const tx = this.pendingCwdTx.get(txId)
    if (!tx) return
    this.pendingCwdTx.delete(txId)
    const { processTable, dispatcher } = this.kernel
    if (tx.created) {
      await processTable.releaseCwdSnapshot(tx.prevRef)
      if (!dispatcher.hasAttachedLaneForContext(tx.contextKey)) {
        await processTable.discardUnattachedProcess(
          tx.contextKey,
          tx.incarnation,
          tx.appliedGeneration,
        )
      } else {
        await processTable.restoreCwdRefIfMatch(
          tx.contextKey,
          tx.incarnation,
          tx.appliedGeneration,
          undefined,
        )
      }
      return
    }
    await processTable.restoreCwdRefIfMatch(
      tx.contextKey,
      tx.incarnation,
      tx.appliedGeneration,
      tx.prevRef,
    )
  }

  private count(tag: number): void {
    if (tag === PAGE_PORT_TAG) this.calls.port++
    else this.calls.lane++
  }

  private enterForkChild(
    parentLaneId: number,
    childContextKey: ContextKey,
    childTaskPid: number,
    authorityTag: number,
  ): ContextKey {
    const { dispatcher, processTable } = this.kernel
    const { parentContextKey, parentIncarnation } = dispatcher.prepareForkEnter(parentLaneId)
    const child = processTable.enterForkChild(
      parentContextKey,
      parentIncarnation,
      childContextKey,
      childTaskPid,
      authorityTag,
    )
    try {
      dispatcher.bindLaneToForkChild(parentLaneId, child)
    } catch (err) {
      void this.exitForkChild(child.childContextKey, ForkExitMode.EXIT).catch(() => {})
      throw err
    }
    return child.childContextKey
  }

  private exitForkChild(childContextKey: ContextKey, mode: ForkExitMode): Promise<void> {
    const { dispatcher, processTable } = this.kernel
    return processTable.exitForkChild(childContextKey, mode, () => {
      dispatcher.rebindLaneFromForkChild(childContextKey)
    })
  }

  private async fenceSpawnLane(laneId: number): Promise<void> {
    const { dispatcher, processTable } = this.kernel
    await dispatcher.detachLaneSettled(laneId)
    const forkChildKeys = processTable.listForkChildrenByAuthority(laneId)
    await Promise.all(forkChildKeys.map((key) => this.exitForkChild(key, ForkExitMode.EXIT)))
    await processTable.reapPending(laneId)
  }

  /** On refusal the lane registration and its doorbell are released; nothing stays attached. */
  private async attach(
    req: Extract<SpawnRequest, { type: typeof KernelRequestType.ATTACH_SPAWNED_LANE }>,
  ): Promise<SpawnedLaneReply> {
    const { supervisor, processTable, dispatcher } = this.kernel
    // Retire any fork child context idempotently before hydrating or refusing the successor (I7).
    if (req.retiresChildContextKey !== undefined) {
      await this.exitForkChild(req.retiresChildContextKey, ForkExitMode.EXEC_COMMIT)
    }
    // A lane id already attached belongs to another request: refuse it and leave it untouched.
    if (supervisor.hasLane(req.laneId)) {
      req.doorbellPort.close()
      throw new VfsErrnoError(Errno.EEXIST, "Lane already attached")
    }
    try {
      const admitted = supervisor.registerExternalLane(req.laneId, req.sab)
      const proc = processTable.claimSpawned(
        req.contextKey,
        req.mode,
        req.sourceContextKey,
        req.parentCaller,
        req.task,
        req.image,
      )
      if (req.slotTable && proc.exec instanceof ExecReservation)
        proc.exec.checkCapacity(req.slotTable.byteLength / SLOT_BYTES)
      let stagedCwd: string | null | undefined
      if (req.cwd !== undefined) {
        if (req.cwd === "/") await processTable.resetCwdToRoot(req.contextKey)
        else await processTable.chdir(req.contextKey, req.cwd)
      } else {
        stagedCwd = await processTable.reconstructCwd(req.contextKey)
      }
      await dispatcher.attachLaneSettled(admitted.view, req.doorbellPort, {
        caller: proc.caller,
        rootPid: req.rootPid,
        generation: req.generation,
        ...(req.slotTable ? { slotTable: req.slotTable } : {}),
        ...(req.park ? { park: req.park } : {}),
      })
      proc.pendingPort = undefined
      if (req.mode === "adopt") this.attaches.adopted++
      else this.attaches.created++
      const initialPipeMaps =
        req.mode === "adopt" && !proc.exec
          ? await dispatcher.initialPipeMaps(req.laneId, req.contextKey)
          : undefined
      return {
        stagedCwd,
        initialPipeMaps,
        eventNotifySlot: dispatcher.eventNotifySlotOf(req.laneId),
      }
    } catch (err) {
      supervisor.releaseLane(req.laneId)
      req.doorbellPort.close()
      throw err
    }
  }

  /** The lane id is the tag of every record the lane clones. */
  private attachAuthority(
    laneId: number,
    sab: SharedArrayBuffer,
    doorbellPort?: MessagePort,
  ): void {
    const { supervisor, dispatcher } = this.kernel
    let admitted
    try {
      admitted = supervisor.registerAuthorityLane(laneId, sab)
    } catch (err) {
      doorbellPort?.close()
      throw err
    }
    try {
      dispatcher.attachAuthorityLane(
        admitted.view,
        (request) => this.handle(request, laneId),
        doorbellPort,
      )
    } catch (err) {
      supervisor.releaseLane(laneId)
      doorbellPort?.close()
      throw err
    }
  }
}
