import { MutationKind } from "../vfs/types.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import type { ExecSelection } from "../vfs/kernel/exec-successor.js"
import { DevfsDriver } from "../vfs/devfs.js"
import type { TaskBinding } from "../vfs/kernel/task-binding.js"
import { DiskfsDriver } from "../vfs/diskfs/engine.js"
import { FaultingMemoryDisk } from "../vfs/diskfs/disk.js"
import { VfsEngine } from "../vfs/engine.js"
import { FsContextTable } from "../vfs/kernel/process-table.js"
import { TmpfsBudget, TmpfsDriver } from "../vfs/tmpfs.js"
import { VfsKernelDispatcher } from "../vfs/transport/kernel-dispatcher.js"
import { LaneSupervisor } from "../vfs/transport/supervisor.js"
import {
  LANE_CONTROL_BYTES,
  OWNER_EPOCH_NONE,
  WORD_OWNER_EPOCH,
  wakeLaneWaiters,
} from "../vfs/transport/lane-layout.js"

interface InstanceEntry {
  readonly dispatcher: VfsKernelDispatcher
  readonly supervisor: LaneSupervisor
  readonly processTable: FsContextTable
  readonly ready: Promise<void>
}

const instances = new Map<number, InstanceEntry>()

type WorkerMsg =
  | {
      readonly type: "create-instance"
      readonly instanceId: number
      readonly backend?: "tmpfs" | "diskfs"
      readonly shortThenLate?: Int32Array
      readonly laneId: number
      readonly contextKey: number
      readonly sab: SharedArrayBuffer
      readonly slotTable?: SharedArrayBuffer
      readonly ttyTable?: SharedArrayBuffer
      readonly readOnlyBindAt?: string
      /** The lane caller's uid and gid; the test default when absent. */
      readonly uid?: number
      /** The lane caller's supplementary groups. */
      readonly groups?: readonly number[]
      readonly cwd?: string
      readonly park?: SharedArrayBuffer
      readonly port: MessagePort
    }
  | {
      readonly type: "attach-lane"
      readonly instanceId: number
      readonly laneId: number
      readonly contextKey: number
      readonly sab: SharedArrayBuffer
      readonly slotTable?: SharedArrayBuffer
      readonly cwd?: string
      readonly park?: SharedArrayBuffer
      readonly port: MessagePort
    }
  | {
      readonly type: "stage-successor"
      readonly instanceId: number
      readonly sourceContextKey: number
      readonly selection: ExecSelection
      /** A spawned child's task; absent, the record is the source's exec successor. */
      readonly task?: TaskBinding
      readonly laneId: number
      readonly contextKey: number
      readonly sab: SharedArrayBuffer
      readonly slotTable?: SharedArrayBuffer
      readonly cwd?: string
      readonly park?: SharedArrayBuffer
      readonly port: MessagePort
      readonly reply: MessagePort
    }
  | {
      readonly type: "revoke-exec-lane" | "retire-predecessor"
      readonly successor?: number
      readonly instanceId: number
      readonly laneId: number
      readonly context: number
      readonly reply: MessagePort
    }
  | {
      readonly type: "publish-process" | "exit-process" | "populate-exec"
      readonly instanceId: number
      readonly contextKey: number
      readonly reply?: MessagePort
    }
  | {
      readonly type: "dispose-instance"
      readonly instanceId: number
    }
  | {
      readonly type: "ping"
      readonly port: MessagePort
    }
  | {
      readonly type: "hold"
      readonly gate: Int32Array
    }
  | {
      readonly type: "stall"
      readonly ms: number
    }

/** Accept a short prefix once, then fail after the next mutation, before its reply. */
class ShortThenLate extends TmpfsDriver {
  attempts!: Int32Array
  override async apply(...args: Parameters<TmpfsDriver["apply"]>) {
    const [caller, tx] = args
    if (tx.kind !== MutationKind.WRITE) return super.apply(caller, tx)
    const previous = Atomics.add(this.attempts, 0, 1)
    if (!previous) return super.apply(caller, { ...tx, bytes: tx.bytes.subarray(0, 3) })
    await super.apply(caller, tx)
    throw new VfsErrnoError(Errno.EAGAIN, "failed after apply")
  }
}

function startInstance(msg: Extract<WorkerMsg, { type: "create-instance" }>): void {
  const budget = new TmpfsBudget(128 * 1024 * 1024)
  const engine = new VfsEngine({ tmpfsBudget: budget })
  const supervisor = new LaneSupervisor()
  const processTable = new FsContextTable(engine)
  const dispatcher = new VfsKernelDispatcher(engine, supervisor, {
    processTable,
    useWaitAsyncDoorbell: true,
  })
  const ready = (async () => {
    if (msg.backend === "diskfs") {
      const disk = new FaultingMemoryDisk()
      const driver = await DiskfsDriver.open(disk, {
        volumeId: `test-diskfs-${msg.instanceId}`,
        formatIfEmpty: true,
        rootMode: 0o755,
        uid: 1000,
        gid: 1000,
      })
      await engine.mount({ at: "/", driver, type: "diskfs" })
    } else {
      const opts = {
        volumeId: `test-tmpfs-${msg.instanceId}`,
        budget,
        rootMode: 0o755,
        uid: 1000,
        gid: 1000,
      }
      const driver = msg.shortThenLate
        ? Object.assign(new ShortThenLate(opts), { attempts: msg.shortThenLate })
        : new TmpfsDriver(opts)
      await engine.mount({ at: "/", driver, type: "tmpfs" })
    }
    if (msg.readOnlyBindAt) {
      const source = await engine.openRoot("/")
      await engine.bindMount(source, msg.readOnlyBindAt, {
        readOnly: true,
        createMountPoint: true,
      })
    }
    if (msg.ttyTable) {
      await engine.mount({
        at: "/dev",
        driver: new DevfsDriver({ ttyTable: msg.ttyTable }),
        type: "devfs",
        createMountPoint: true,
      })
    }
    const admitted = supervisor.registerExternalLane(msg.laneId, msg.sab)
    dispatcher.attachLane(admitted.view, msg.port, {
      caller: testCaller(msg.contextKey, msg.uid, msg.groups),
      ...(msg.slotTable ? { slotTable: msg.slotTable } : {}),
      ...(msg.park ? { park: msg.park } : {}),
    })
  })()
  failLaneUnlessReady(msg, ready)
  instances.set(msg.instanceId, { dispatcher, supervisor, processTable, ready })
}

/** How long an instance's setup may take before its lane fails: a hang cap far above any setup. */
const INSTANCE_SETUP_CAP_MS = 60_000

/**
 * If the instance's setup fails or does not finish within the cap, its lane never attaches, so
 * mark the lane owner-lost and wake it. The guest's first call then fails with an owner-lost error
 * where it waits, on any thread, instead of waiting for an attach that never comes.
 */
function failLaneUnlessReady(
  msg: Extract<WorkerMsg, { type: "create-instance" }>,
  ready: Promise<void>,
): void {
  const fail = (reason: unknown) => {
    console.error(`test filesystem ${msg.instanceId} setup failed:`, reason)
    const ctrl = new Int32Array(msg.sab, 0, LANE_CONTROL_BYTES / Int32Array.BYTES_PER_ELEMENT)
    Atomics.store(ctrl, WORD_OWNER_EPOCH, OWNER_EPOCH_NONE)
    wakeLaneWaiters(ctrl, msg.park ? new Int32Array(msg.park) : undefined, msg.port)
  }
  const timer = setTimeout(
    () => fail(new Error(`setup did not finish within ${INSTANCE_SETUP_CAP_MS} ms`)),
    INSTANCE_SETUP_CAP_MS,
  )
  ready.then(
    () => clearTimeout(timer),
    (error: unknown) => {
      clearTimeout(timer)
      fail(error)
    },
  )
}

function testCaller(contextKey: number, uid = 1000, groups: readonly number[] = []) {
  return { uid, gid: uid, groups, contextKey, umask: 0 }
}

/**
 * Spawn or exec staging as the kernel worker does it: clone kept fds, claim the record, attach
 * the lane. Without a task the record is the source's exec successor and shares its locks.
 */
async function reserveSuccessor(
  msg: Extract<WorkerMsg, { type: "stage-successor" }>,
): Promise<void> {
  const existing = instances.get(msg.instanceId)
  if (!existing) {
    msg.reply.postMessage({ error: "test filesystem instance is gone" })
    return
  }
  await existing.ready
  const { processTable, supervisor, dispatcher } = existing
  try {
    const kernelFds = msg.task
      ? await processTable.spawnProcess(
          msg.sourceContextKey,
          msg.contextKey,
          msg.selection.fds,
          0,
          msg.task,
        )
      : await processTable.reserveExec(msg.sourceContextKey, msg.contextKey, msg.selection, 0)
    const proc = processTable.claimSpawned(
      msg.contextKey,
      "adopt",
      msg.sourceContextKey,
      testCaller(msg.sourceContextKey),
      msg.task,
    )
    let stagedCwd: string | null | undefined
    if (msg.cwd !== undefined) {
      if (msg.cwd === "/") await processTable.resetCwdToRoot(msg.contextKey)
      else await processTable.chdir(msg.contextKey, msg.cwd)
    } else {
      stagedCwd = await processTable.reconstructCwd(msg.contextKey)
    }
    const admitted = supervisor.registerExternalLane(msg.laneId, msg.sab)
    dispatcher.attachLane(admitted.view, msg.port, {
      caller: proc.caller,
      ...(msg.slotTable ? { slotTable: msg.slotTable } : {}),
      ...(msg.park ? { park: msg.park } : {}),
    })
    proc.pendingPort = undefined
    msg.reply.postMessage({ kernelFds, ...(stagedCwd !== undefined ? { stagedCwd } : {}) })
  } catch (error) {
    supervisor.releaseLane(msg.laneId)
    msg.port.close()
    await processTable.exitProcess(msg.contextKey)
    msg.reply.postMessage({ error: String(error) })
  }
}

async function settleExecLane(
  msg: Extract<WorkerMsg, { type: "revoke-exec-lane" | "retire-predecessor" }>,
) {
  const existing = instances.get(msg.instanceId)
  if (existing) await existing.ready
  const releasePin = msg.type === "retire-predecessor"
  await existing?.dispatcher.detachLaneSettled(msg.laneId, { releasePin })
  if (releasePin) await existing?.processTable.retireContext(msg.context, msg.successor)
  msg.reply.postMessage(null)
}

async function settleProcess(
  msg: Extract<WorkerMsg, { type: "publish-process" | "exit-process" | "populate-exec" }>,
) {
  const existing = instances.get(msg.instanceId)
  if (existing) await existing.ready
  if (msg.type === "populate-exec") {
    msg.reply?.postMessage(await existing?.processTable.populateExec(msg.contextKey))
    return
  }
  if (msg.type === "publish-process") existing?.processTable.publishProcess(msg.contextKey)
  else await existing?.processTable.exitProcess(msg.contextKey)
  msg.reply?.postMessage(null)
}

async function attachLane(msg: Extract<WorkerMsg, { type: "attach-lane" }>): Promise<void> {
  const existing = instances.get(msg.instanceId)
  if (!existing) return
  await existing.ready
  const caller = { uid: 1000, gid: 1000, groups: [], contextKey: msg.contextKey, umask: 0 }
  if (msg.cwd !== undefined) {
    if (!existing.processTable.getProcess(msg.contextKey)) {
      existing.processTable.createProcess({ contextKey: msg.contextKey, caller })
    }
    if (msg.cwd === "/") await existing.processTable.resetCwdToRoot(msg.contextKey)
    else await existing.processTable.chdir(msg.contextKey, msg.cwd)
  }
  const admitted = existing.supervisor.registerExternalLane(msg.laneId, msg.sab)
  existing.dispatcher.attachLane(admitted.view, msg.port, {
    caller,
    ...(msg.slotTable ? { slotTable: msg.slotTable } : {}),
    ...(msg.park ? { park: msg.park } : {}),
  })
}

const scope = globalThis as unknown as {
  onmessage: ((ev: MessageEvent<WorkerMsg>) => void) | null
}

scope.onmessage = (event: MessageEvent<WorkerMsg>) => {
  const msg = event.data
  if (msg.type === "create-instance") {
    startInstance(msg)
    return
  }
  if (msg.type === "attach-lane") {
    void attachLane(msg)
    return
  }
  if (msg.type === "revoke-exec-lane" || msg.type === "retire-predecessor") {
    void settleExecLane(msg)
    return
  }
  if (msg.type === "stage-successor") {
    void reserveSuccessor(msg)
    return
  }
  if (
    msg.type === "publish-process" ||
    msg.type === "exit-process" ||
    msg.type === "populate-exec"
  ) {
    void settleProcess(msg)
    return
  }
  if (msg.type === "ping") {
    msg.port.postMessage(null)
    msg.port.close()
    return
  }
  if (msg.type === "hold") {
    Atomics.store(msg.gate, 0, 1)
    Atomics.notify(msg.gate, 0)
    Atomics.wait(msg.gate, 0, 1, 30000)
    Atomics.store(msg.gate, 0, 3)
    Atomics.notify(msg.gate, 0)
    return
  }
  if (msg.type === "stall") {
    // Hold this Worker's event loop, so messages posted after this one wait behind it.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, msg.ms)
    return
  }
  const existing = instances.get(msg.instanceId)
  if (!existing) return
  instances.delete(msg.instanceId)
  void existing.ready.then(() => existing.dispatcher.close()).catch(() => {})
}
