import { bootEpochNs } from "../core/control/boot-clock.js"
import { expect, test } from "bun:test"
import { EBUSY, EINVAL, EIO, ENOSYS, ESRCH } from "../core/control/errno.ts"
import { BootOutcomeKind, PowerAction, RebootCommand } from "../core/control/boot-types.js"
import { DeviceNumber, TtyDeviceKind } from "../core/filesystem.js"
import { controlLoad, controlStore } from "../proc/control.js"
import {
  collectDirectoryProcess,
  createDirectory,
  createDirectoryLifetime,
  directoryJobIdentity,
  directoryLogicalMembers,
  directoryProcesses,
  directoryProcessParentWord,
  directoryReaperPid,
  directoryState,
  findDirectoryProcess,
  probeDirectoryLogicalPid,
  readDirectoryParentWord,
  reserveDirectoryProcess,
  returnDirectoryProcess,
} from "../proc/directory.js"
import { createRaiseSigpipe } from "../browser/worker/process-bindings.js"
import type { SignalDispatcher } from "../proc/abi/signal-dispatcher.js"
import { ProcessIdentityAllocator } from "../proc/identity.js"
import { claimOutcome, readOutcome } from "../proc/outcome.js"
import { PipePublicationRegistry } from "../proc/pipes.js"
import {
  applySignalDisposition,
  changeSignalMask,
  SIGNAL_BLOCKED,
  SIGNAL_PENDING,
  SIGNAL_QUEUED_PENDING,
  SignalClaim,
  SignalDisposition,
  SignalMaskHow,
  setSignalDisposition,
} from "../proc/signals.js"

const signalBit = (sig: number): bigint => 1n << BigInt(sig - 1)
import {
  allocateOwnerRequestArea,
  OWNER_DOORBELL_BYTES,
  OwnerRequestLane,
} from "../proc/owner/lane.js"
import { OwnerControlType, OwnerPageType } from "../proc/owner/message-types.js"
import {
  encodeOwnerKillGroup,
  encodeOwnerKillPid,
  encodeOwnerReboot,
  encodeOwnerSignalDisposition,
  encodeOwnerSignalMask,
  encodeOwnerDefaultStop,
} from "../proc/owner/request-codec.js"
import {
  encodeOwnerItimerSet,
  encodeOwnerTimerCreate,
  encodeOwnerTimerSettime,
  ItimerWhich,
  TimerClock,
  TimerNotify,
} from "../proc/owner/timer-codec.js"
import { LANE_TOTAL_BYTES, VfsOpcode } from "../vfs/transport/lane-layout.js"
import { VfsWasiFileSystem } from "../vfs/wasi/adapter.js"
import { ProcessOwnerService, type OwnerPageMessage } from "../proc/owner/service.js"
import { allocateTtyTable, TTY_GROUP_ID, TtyTableView, TtyTableWriter } from "../proc/tty/table.js"
import { HOST_TTY_CALLER, HOST_TTY_IMAGE_KEY } from "../proc/tty/caller.js"
import { TtyController } from "../proc/tty/controller.js"
import {
  JobLifetime,
  ObservationSourceKind,
  ProcessExitKind,
  Signal,
  type ProcessExit,
} from "../proc/types.js"
import { checkAdmittedIdentity } from "../proc/supervisor/helpers.js"
import { SpawnFinalizer } from "../proc/supervisor/spawn-finalizer.js"
import { createWiredSupervisor } from "./support/owned-supervisor.js"
import { ExecutableRegistry } from "../proc/registry.js"
import { ProcessTable } from "../proc/table.js"
import { DevfsDriver } from "../vfs/devfs.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import { NodeKinds } from "../core/node-kinds.js"
import { pathStatToFileStat } from "../vfs/wasi/errno-map.js"
import { ROOT_CALLER } from "../vfs/types.js"
import { SigchldFlags } from "../proc/directory/admission.js"
import { RuntimeSignalFlags, RuntimeSignalMode } from "../core/control/signal-restart.js"

const ROOT_KEY = 1
const GUEST_UID = 1000
const GUEST_GID = 1000
const GUEST_CALLER = { ...ROOT_CALLER, uid: GUEST_UID, gid: GUEST_GID }
const ENCODER = new TextEncoder()
const DECODER = new TextDecoder()

interface BootOwnerHarness {
  readonly service: ProcessOwnerService
  readonly messages: OwnerPageMessage[]
  readonly directory: SharedArrayBuffer
  readonly identity: SharedArrayBuffer
  readonly identities: ProcessIdentityAllocator
  readonly pipes: PipePublicationRegistry
  readonly ttyTable: SharedArrayBuffer
  readonly rootSlot: number
  readonly rootPid: number
  readonly rootJob: number
  readonly initLane: OwnerRequestLane
  readonly initArea: ReturnType<typeof allocateOwnerRequestArea>
  readonly initImageKey: number
  spawnRow(
    parentPid: number,
    kind?: "process" | "thread",
    job?: number,
  ): {
    readonly pid: number
    readonly slot: number
    readonly job: number
    readonly imageKey: number
    readonly lane: OwnerRequestLane
  }
  request(lane: OwnerRequestLane, frame: Uint8Array): Promise<number>
  confirm(
    slot: number,
    pid: number,
    retire?: boolean,
  ): Extract<OwnerPageMessage, { type: typeof OwnerPageType.PROCESS_CONFIRMED }>
  forceStop(): Extract<OwnerPageMessage, { type: typeof OwnerPageType.BOOT_FORCE_STOPPED }>
  stop(): void
}

function createOwnerHarness(reaperPid: number): BootOwnerHarness {
  const messages: OwnerPageMessage[] = []
  const service = new ProcessOwnerService(
    {
      postMessage(message) {
        messages.push(message)
      },
    },
    undefined,
    undefined,
    undefined,
    null,
  )
  const doorbell = new SharedArrayBuffer(OWNER_DOORBELL_BYTES)
  service.handle({ type: OwnerControlType.DOORBELL, doorbell, bootEpochNs: bootEpochNs() })

  const identities = new ProcessIdentityAllocator()
  const directory = createDirectory(32, reaperPid)
  const rootPid = identities.pid()
  const rootJob = identities.job()
  const rootReserved = reserveDirectoryProcess(
    { directory, slot: -1, pid: 0 },
    rootPid,
    0,
    rootJob,
    rootPid,
    undefined,
    true,
    JobLifetime.INDEPENDENT,
    "process",
  )
  const pipes = new PipePublicationRegistry({ wake: directoryState(rootReserved).wake })
  pipes.registerProcess(rootPid)
  const ttyTable = allocateTtyTable()
  const vfsAllocator = new SharedArrayBuffer(16)

  service.handle({
    type: OwnerControlType.ROOT,
    key: ROOT_KEY,
    directory,
    slot: rootReserved.slot,
    pid: rootPid,
    contextKey: 1,
    identity: identities.buffer,
    pipeRegistry: pipes.handle(),
    vfsAllocator,
    ttyTable,
  })

  let nextImageKey = 10
  let nextControlId = 1

  const registerLaneImage = (slot: number, pid: number, contextKey: number) => {
    const key = nextImageKey++
    const area = allocateOwnerRequestArea()
    service.handle({
      type: OwnerControlType.IMAGE,
      key,
      root: ROOT_KEY,
      directory,
      slot,
      pid,
      generation: 1,
      contextKey,
      caller: GUEST_CALLER,
      lane: area.lane,
      body: area.body,
    })
    return { key, area, lane: new OwnerRequestLane(area, doorbell) }
  }

  const init = registerLaneImage(rootReserved.slot, rootPid, 1)

  const spawnRow = (parentPid: number, kind: "process" | "thread" = "process", job?: number) => {
    const parentRow = findDirectoryProcess({ directory, slot: -1, pid: 0 }, parentPid)!
    const pid = identities.pid()
    const targetJob = job ?? identities.job()
    const existingJobSlot = job === undefined ? undefined : parentRow.jobSlot
    const reserved = reserveDirectoryProcess(
      { directory, slot: parentRow.slot, pid: parentRow.pid },
      pid,
      parentPid,
      targetJob,
      parentPid,
      existingJobSlot,
      false,
      JobLifetime.INDEPENDENT,
      kind,
    )
    pipes.registerProcess(pid)
    const reg = registerLaneImage(reserved.slot, pid, pid + 100)
    return { pid, slot: reserved.slot, job: targetJob, imageKey: reg.key, lane: reg.lane }
  }

  const request = async (lane: OwnerRequestLane, frame: Uint8Array): Promise<number> => {
    const id = lane.publish(frame)
    for (let i = 0; i < 200; i++) {
      const result = lane.result(id)
      if (result !== undefined) return result
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
    throw new Error("owner request did not settle")
  }

  const confirm = (slot: number, pid: number, retire = false) => {
    const id = nextControlId++
    const start = messages.length
    service.handle({
      type: OwnerControlType.CONFIRM_PROCESS,
      id,
      root: ROOT_KEY,
      slot,
      pid,
      ...(retire ? { retire: true } : {}),
    })
    const reply = messages
      .slice(start)
      .find(
        (m): m is Extract<OwnerPageMessage, { type: typeof OwnerPageType.PROCESS_CONFIRMED }> =>
          m.type === OwnerPageType.PROCESS_CONFIRMED && m.id === id,
      )
    if (!reply) throw new Error("missing PROCESS_CONFIRMED")
    return reply
  }

  const forceStop = () => {
    const id = nextControlId++
    const start = messages.length
    service.handle({
      type: OwnerControlType.BOOT_FORCE_STOP,
      id,
      root: ROOT_KEY,
    })
    const reply = messages
      .slice(start)
      .find(
        (m): m is Extract<OwnerPageMessage, { type: typeof OwnerPageType.BOOT_FORCE_STOPPED }> =>
          m.type === OwnerPageType.BOOT_FORCE_STOPPED && m.id === id,
      )
    if (!reply) throw new Error("missing BOOT_FORCE_STOPPED")
    return reply
  }

  return {
    service,
    messages,
    directory,
    identity: identities.buffer,
    identities,
    pipes,
    ttyTable,
    rootSlot: rootReserved.slot,
    rootPid,
    rootJob,
    initLane: init.lane,
    initArea: init.area,
    initImageKey: init.key,
    spawnRow,
    request,
    confirm,
    forceStop,
    stop: () => service.stop(),
  }
}

test("PID 1 signal immunity protects leader and threads across direct, group, mask, disposition, and stop paths", async () => {
  const h = createOwnerHarness(1)
  try {
    expect(directoryReaperPid(h.directory)).toBe(1)
    const initThread = h.spawnRow(1, "thread", h.rootJob)
    const child = h.spawnRow(1, "process")

    // Direct SIGKILL, SIGTERM, SIGSTOP, SIGTSTP on PID 1 are ignored when unhandled.
    expect(await h.request(child.lane, encodeOwnerKillPid(1, Signal.SIGKILL))).toBe(0)
    expect(await h.request(child.lane, encodeOwnerKillPid(1, Signal.SIGTERM))).toBe(0)
    expect(await h.request(child.lane, encodeOwnerKillPid(1, Signal.SIGSTOP))).toBe(0)
    expect(await h.request(child.lane, encodeOwnerKillPid(1, Signal.SIGTSTP))).toBe(0)
    expect(await h.request(child.lane, encodeOwnerKillPid(initThread.pid, Signal.SIGKILL))).toBe(0)

    const initRow = findDirectoryProcess({ directory: h.directory, slot: -1, pid: 0 }, 1)!
    const threadRow = findDirectoryProcess(
      { directory: h.directory, slot: -1, pid: 0 },
      initThread.pid,
    )!
    expect(readOutcome(initRow.signals.outcome)).toBeNull()
    expect(readOutcome(threadRow.signals.outcome)).toBeNull()
    expect(controlLoad(initRow.signals.jobStop!, 0)).toBe(0)

    // Group SIGKILL targeting PID 1's process group (pgid 1) kills non-init members
    // while protecting PID 1 AND its thread row.
    expect(await h.request(child.lane, encodeOwnerKillGroup(1, Signal.SIGKILL))).toBe(0)
    expect(readOutcome(initRow.signals.outcome)).toBeNull()
    expect(readOutcome(threadRow.signals.outcome)).toBeNull()
    const deadChildRow = findDirectoryProcess(
      { directory: h.directory, slot: -1, pid: 0 },
      child.pid,
    )!
    expect(readOutcome(deadChildRow.signals.outcome)).toMatchObject({
      kind: ProcessExitKind.SIGNALED,
      code: Signal.SIGKILL,
    })

    const sender = h.spawnRow(1, "process")

    // Self default stop on PID 1 is ignored.
    expect(await h.request(h.initLane, encodeOwnerDefaultStop(Signal.SIGSTOP))).toBe(0)
    expect(controlLoad(initRow.signals.jobStop!, 0)).toBe(0)

    // Installing a handler on SIGUSR1 allows delivery to PID 1.
    expect(
      await h.request(
        h.initLane,
        encodeOwnerSignalDisposition(Signal.SIGUSR1, RuntimeSignalMode.HANDLE),
      ),
    ).toBe(0)
    expect(await h.request(sender.lane, encodeOwnerKillPid(1, Signal.SIGUSR1))).toBe(0)
    expect((controlLoad(initRow.signals.signalState, Signal.SIGUSR1) & SIGNAL_PENDING) !== 0).toBe(
      true,
    )

    // Blocking SIGUSR1, resetting to DEFAULT, and unblocking never kills PID 1.
    expect(
      await h.request(
        h.initLane,
        encodeOwnerSignalMask(SignalMaskHow.BLOCK, signalBit(Signal.SIGUSR1)),
      ),
    ).toBe(0)
    expect(
      await h.request(
        h.initLane,
        encodeOwnerSignalDisposition(Signal.SIGUSR1, RuntimeSignalMode.DEFAULT),
      ),
    ).toBe(0)
    expect(
      await h.request(
        h.initLane,
        encodeOwnerSignalMask(SignalMaskHow.UNBLOCK, signalBit(Signal.SIGUSR1)),
      ),
    ).toBe(0)
    expect(readOutcome(initRow.signals.outcome)).toBeNull()

    // Host forceStop() bypasses PID 1 immunity and terminates both PID 1 and descendants.
    const stopped = h.forceStop()
    expect(stopped.outcome).toEqual({ kind: BootOutcomeKind.STOPPED })
    expect(readOutcome(initRow.signals.outcome)?.kind).toBe(ProcessExitKind.SIGNALED)
    expect(readOutcome(threadRow.signals.outcome)?.kind).toBe(ProcessExitKind.SIGNALED)
    const childRow = findDirectoryProcess({ directory: h.directory, slot: -1, pid: 0 }, child.pid)!
    expect(readOutcome(childRow.signals.outcome)?.kind).toBe(ProcessExitKind.SIGNALED)
  } finally {
    h.stop()
  }
})

test("kill(-1, sig) broadcasts in boot mode excluding caller and PID 1, and stays -ENOSYS in library mode", async () => {
  const lib = createOwnerHarness(0)
  try {
    expect(await lib.request(lib.initLane, encodeOwnerKillPid(-1, Signal.SIGTERM))).toBe(-ENOSYS)
    expect(await lib.request(lib.initLane, encodeOwnerReboot(RebootCommand.POWER_OFF))).toBe(
      -ENOSYS,
    )
  } finally {
    lib.stop()
  }

  const boot = createOwnerHarness(1)
  try {
    // Only PID 1 exists: kill(-1, 0) returns -ESRCH.
    expect(await boot.request(boot.initLane, encodeOwnerKillPid(-1, 0))).toBe(-ESRCH)

    const a = boot.spawnRow(1, "process")
    const b = boot.spawnRow(1, "process")

    // Cross-tree sibling probe and kill(1, 0) probe are authorized in boot mode.
    expect(probeDirectoryLogicalPid(boot.directory, a.pid, b.pid, a.slot)).toBe(true)
    expect(probeDirectoryLogicalPid(boot.directory, a.pid, 1, a.slot)).toBe(true)

    // From `a`, kill(-1, 0) finds `b` (excluding caller `a` and PID 1).
    expect(await boot.request(a.lane, encodeOwnerKillPid(-1, 0))).toBe(0)

    // From `a`, kill(-1, SIGTERM) terminates `b` while leaving `a` and PID 1 alive.
    expect(await boot.request(a.lane, encodeOwnerKillPid(-1, Signal.SIGTERM))).toBe(0)
    const row1 = findDirectoryProcess({ directory: boot.directory, slot: -1, pid: 0 }, 1)!
    const rowA = findDirectoryProcess({ directory: boot.directory, slot: -1, pid: 0 }, a.pid)!
    const rowB = findDirectoryProcess({ directory: boot.directory, slot: -1, pid: 0 }, b.pid)!
    expect(readOutcome(row1.signals.outcome)).toBeNull()
    expect(readOutcome(rowA.signals.outcome)).toBeNull()
    expect(readOutcome(rowB.signals.outcome)).toEqual({
      kind: ProcessExitKind.SIGNALED,
      code: Signal.SIGTERM,
      status: 128 + Signal.SIGTERM,
    })

    // Now only `a` and PID 1 are live: `a` calling kill(-1, 0) returns -ESRCH.
    expect(await boot.request(a.lane, encodeOwnerKillPid(-1, 0))).toBe(-ESRCH)
  } finally {
    boot.stop()
  }
})

test("orphan reparenting updates live getppid() across leader and threads, and honors PID 1 SIGCHLD/SA_NOCLDWAIT policies", async () => {
  const h = createOwnerHarness(1)
  try {
    // 1. Running child + thread reparented to PID 1 when multi-threaded parent exits.
    const parent = h.spawnRow(1, "process")
    const parentThread = h.spawnRow(parent.pid, "thread", parent.job)
    const orphan = h.spawnRow(parent.pid, "process")
    const orphanThread = h.spawnRow(orphan.pid, "thread", orphan.job)
    const orphanParentWord = directoryProcessParentWord({
      directory: h.directory,
      slot: orphan.slot,
      pid: orphan.pid,
    })
    const orphanThreadParentWord = directoryProcessParentWord({
      directory: h.directory,
      slot: orphanThread.slot,
      pid: orphanThread.pid,
    })
    expect(readDirectoryParentWord(orphanParentWord, orphan.pid, 0)).toBe(parent.pid)
    expect(readDirectoryParentWord(orphanThreadParentWord, orphanThread.pid, 0)).toBe(parent.pid)

    // Exiting only the parent's secondary thread does NOT reparent yet.
    const ptRow = directoryState({
      directory: h.directory,
      slot: parentThread.slot,
      pid: parentThread.pid,
    })
    claimOutcome(ptRow.signals.outcome, { kind: ProcessExitKind.EXITED, code: 0 })
    h.confirm(parentThread.slot, parentThread.pid)
    expect(readDirectoryParentWord(orphanParentWord, orphan.pid, 0)).toBe(parent.pid)

    // Exiting the parent's leader reparents both orphan leader and orphan thread.
    const pRow = directoryState({ directory: h.directory, slot: parent.slot, pid: parent.pid })
    claimOutcome(pRow.signals.outcome, { kind: ProcessExitKind.EXITED, code: 0 })
    h.confirm(parent.slot, parent.pid)
    expect(readDirectoryParentWord(orphanParentWord, orphan.pid, 0)).toBe(1)
    expect(readDirectoryParentWord(orphanThreadParentWord, orphanThread.pid, 0)).toBe(1)
    const orphanRowAfter = directoryState({
      directory: h.directory,
      slot: orphan.slot,
      pid: orphan.pid,
    })
    const orphanThreadAfter = directoryState({
      directory: h.directory,
      slot: orphanThread.slot,
      pid: orphanThread.pid,
    })
    expect(orphanRowAfter.parentPid).toBe(1)
    // Thread row keeps its execution parent = orphan leader while logical parent = 1.
    expect(orphanThreadAfter.parentPid).toBe(orphan.pid)
    expect(orphanThreadAfter.processIdentity.parentPid).toBe(1)

    // 2. Already-confirmed child adopted under PID 1 SA_NOCLDWAIT + HANDLE:
    // auto-reaped without ever becoming visible to PID 1, AND delivers SIGCHLD!
    expect(
      await h.request(
        h.initLane,
        encodeOwnerSignalDisposition(
          Signal.SIGCHLD,
          RuntimeSignalMode.HANDLE | RuntimeSignalFlags.NOCLDWAIT,
        ),
      ),
    ).toBe(0)
    const parent2 = h.spawnRow(1, "process")
    const zombieChild = h.spawnRow(parent2.pid, "process")
    const zRow = directoryState({
      directory: h.directory,
      slot: zombieChild.slot,
      pid: zombieChild.pid,
    })
    claimOutcome(zRow.signals.outcome, { kind: ProcessExitKind.EXITED, code: 7 })
    const zConfirm = h.confirm(zombieChild.slot, zombieChild.pid)
    expect(zConfirm.autoReaped).toBe(false)
    expect(controlLoad(zRow.confirmed, 0)).toBe(1)

    // Parent2 exits -> zombieChild is adopted & auto-reaped directly.
    const p2Row = directoryState({ directory: h.directory, slot: parent2.slot, pid: parent2.pid })
    claimOutcome(p2Row.signals.outcome, { kind: ProcessExitKind.EXITED, code: 0 })
    const p2Confirm = h.confirm(parent2.slot, parent2.pid)
    expect(p2Confirm.adoptedAutoReaped).toEqual([{ pid: zombieChild.pid, job: zombieChild.job }])
    // Zombie child was collected directly and is gone from directory.
    expect(
      findDirectoryProcess({ directory: h.directory, slot: -1, pid: 0 }, zombieChild.pid),
    ).toBeUndefined()
    // PID 1 received SIGCHLD for the adopted auto-reaped child!
    const initRow = findDirectoryProcess({ directory: h.directory, slot: -1, pid: 0 }, 1)!
    expect((controlLoad(initRow.signals.signalState, Signal.SIGCHLD) & SIGNAL_PENDING) !== 0).toBe(
      true,
    )

    // 3. Already-confirmed child adopted under PID 1 blocked SIGCHLD + SIG_DFL:
    // reparented to PID 1 and SIGCHLD queued cleanly.
    applySignalDisposition(initRow.signals.signalState, Signal.SIGCHLD, SignalDisposition.IGNORE)
    controlStore(initRow.sigchldFlags, 0, SigchldFlags.NONE)
    applySignalDisposition(initRow.signals.signalState, Signal.SIGCHLD, SignalDisposition.DEFAULT)
    changeSignalMask(initRow.signals.signalState, SignalMaskHow.BLOCK, signalBit(Signal.SIGCHLD))
    const parent3 = h.spawnRow(1, "process")
    const zombie3 = h.spawnRow(parent3.pid, "process")
    const z3Row = directoryState({ directory: h.directory, slot: zombie3.slot, pid: zombie3.pid })
    claimOutcome(z3Row.signals.outcome, { kind: ProcessExitKind.EXITED, code: 9 })
    h.confirm(zombie3.slot, zombie3.pid)
    const p3Row = directoryState({ directory: h.directory, slot: parent3.slot, pid: parent3.pid })
    claimOutcome(p3Row.signals.outcome, { kind: ProcessExitKind.EXITED, code: 0 })
    const p3Confirm = h.confirm(parent3.slot, parent3.pid)
    expect(p3Confirm.adoptedAutoReaped).toBeUndefined()
    const z3Adopted = findDirectoryProcess(
      { directory: h.directory, slot: -1, pid: 0 },
      zombie3.pid,
    )!
    expect(z3Adopted.parentPid).toBe(1)
    expect(z3Adopted.processIdentity.parentPid).toBe(1)
    expect((controlLoad(initRow.signals.signalState, Signal.SIGCHLD) & SIGNAL_BLOCKED) !== 0).toBe(
      true,
    )
    expect((controlLoad(initRow.signals.signalState, Signal.SIGCHLD) & SIGNAL_PENDING) !== 0).toBe(
      true,
    )
    expect(directoryLogicalMembers(h.directory, zombie3.pid).length).toBe(1)
  } finally {
    h.stop()
  }
})

test("bootState serializes reboot(2), delayed PID 1 exit vs reboot/forceStop, and rejects post-shutdown exec", async () => {
  // Case 1: reboot(RB_HALT_SYSTEM) with signed i32 value, invalid cmd -> -EINVAL, second reboot -> -EBUSY.
  const h1 = createOwnerHarness(1)
  try {
    expect(await h1.request(h1.initLane, encodeOwnerReboot(0x12345678))).toBe(-EINVAL)
    const signedHalt = RebootCommand.HALT_SYSTEM | 0
    expect(signedHalt).toBeLessThan(0)
    expect(await h1.request(h1.initLane, encodeOwnerReboot(signedHalt))).toBe(0)
    const transition = h1.messages.find(
      (m): m is Extract<OwnerPageMessage, { type: typeof OwnerPageType.BOOT_TRANSITION }> =>
        m.type === OwnerPageType.BOOT_TRANSITION,
    )
    expect(transition?.outcome).toEqual({
      kind: BootOutcomeKind.POWER_ACTION,
      action: PowerAction.Halt,
    })
    // Subsequent forceStop preserves the winning POWER_ACTION outcome.
    const stopReply = h1.forceStop()
    expect(stopReply.outcome).toEqual({
      kind: BootOutcomeKind.POWER_ACTION,
      action: PowerAction.Halt,
    })
  } finally {
    h1.stop()
  }

  // Case 2: PID 1 already claimed exit outcome before child's reboot(RB_POWER_OFF) arrives -> INIT_EXITED wins!
  const h2 = createOwnerHarness(1)
  try {
    const child = h2.spawnRow(1, "process")
    const initRow = findDirectoryProcess({ directory: h2.directory, slot: -1, pid: 0 }, 1)!
    const exitOutcome: ProcessExit = { kind: ProcessExitKind.EXITED, code: 33, status: 33 }
    claimOutcome(initRow.signals.outcome, exitOutcome)
    expect(await h2.request(child.lane, encodeOwnerReboot(RebootCommand.POWER_OFF))).toBe(-EBUSY)
    const transition = h2.messages.find(
      (m): m is Extract<OwnerPageMessage, { type: typeof OwnerPageType.BOOT_TRANSITION }> =>
        m.type === OwnerPageType.BOOT_TRANSITION,
    )
    expect(transition?.outcome).toEqual({
      kind: BootOutcomeKind.INIT_EXITED,
      exit: exitOutcome,
    })
    // Surviving child was force-killed by INIT_EXITED teardown.
    const childRow = findDirectoryProcess({ directory: h2.directory, slot: -1, pid: 0 }, child.pid)!
    expect(readOutcome(childRow.signals.outcome)?.kind).toBe(ProcessExitKind.SIGNALED)
  } finally {
    h2.stop()
  }

  // Case 3: PID 1 claimed exit outcome before host forceStop() -> INIT_EXITED wins over STOPPED!
  const h3 = createOwnerHarness(1)
  try {
    const initRow = findDirectoryProcess({ directory: h3.directory, slot: -1, pid: 0 }, 1)!
    const exitOutcome: ProcessExit = { kind: ProcessExitKind.EXITED, code: 19, status: 19 }
    claimOutcome(initRow.signals.outcome, exitOutcome)
    const reply = h3.forceStop()
    expect(reply.outcome).toEqual({
      kind: BootOutcomeKind.INIT_EXITED,
      exit: exitOutcome,
    })
  } finally {
    h3.stop()
  }
})

test("/dev/console pins (slot, generation), decodes noctty: true, returns ENXIO after close, and never rebinds on slot reuse", async () => {
  const ttyTable = allocateTtyTable()
  const devfs = new DevfsDriver({ ttyTable })
  const view = new TtyTableView(ttyTable)

  // Before console publication: /dev/console does not exist (library mode).
  expect(
    await devfs.lookup(GUEST_CALLER, devfs.rootInode, ENCODER.encode("console")),
  ).toBeUndefined()

  // Publish slot 0 gen 1 as booted console owned by 1000:1000 (0620).
  const controller = new TtyController(ttyTable, {
    signalGroup: () => undefined,
    signalSessionLeader: () => {},
    hasLiveGroupInSession: () => false,
    isSigttouIgnoredOrBlocked: () => false,
  })
  const consoleDesc = controller.openHostMaster(80, 24, {
    owner: { uid: GUEST_UID, gid: GUEST_GID },
    console: true,
  })
  expect(consoleDesc.slot).toBe(0)
  expect(view.consoleIdentity()).toEqual({ slot: 0, generation: consoleDesc.generation })

  const looked = await devfs.lookup(GUEST_CALLER, devfs.rootInode, ENCODER.encode("console"))
  expect(looked).toBeDefined()
  expect(looked!.entryVersion).toBe(`dev:console:0:${consoleDesc.generation}`)
  expect(looked!.inode.rdev).toBe(DeviceNumber.CONSOLE)
  expect(looked!.inode.uid).toBe(GUEST_UID)
  expect(looked!.inode.gid).toBe(TTY_GROUP_ID)
  expect(looked!.inode.mode).toBe(0o620)

  const fileStat = pathStatToFileStat({
    ino: looked!.inode.ino,
    dev: looked!.inode.dev,
    kind: NodeKinds.DEVICE,
    mode: looked!.inode.mode,
    uid: looked!.inode.uid,
    gid: looked!.inode.gid,
    nlink: looked!.inode.nlink,
    size: 0n,
    blocks: 0n,
    atimeNs: looked!.inode.atimeNs,
    mtimeNs: looked!.inode.mtimeNs,
    ctimeNs: looked!.inode.ctimeNs,
    rdev: looked!.inode.rdev,
    version: {
      entry: looked!.entryVersion,
      file: looked!.inode.fileIdentity,
      content: looked!.inode.contentVersion,
      metadata: looked!.inode.metadataVersion,
    },
  })
  expect(fileStat.ttyDevice).toEqual({
    kind: TtyDeviceKind.CONSOLE,
    slot: 0,
    generation: consoleDesc.generation,
    noctty: true,
  })

  // /dev readdir includes "console" while open.
  const page = await devfs.readDirectory(GUEST_CALLER, devfs.rootInode, {}, 64)
  expect(page.entries.some((e) => DECODER.decode(e.name) === "console")).toBe(true)

  // Open a slave hold, write buffered bytes, then beginHostCloseAndDrain:
  const slaveCaller = {
    ...HOST_TTY_CALLER,
    imageKey: 99,
    holder: 99,
    uid: GUEST_UID,
    gid: GUEST_GID,
    logicalPid: 2,
  }
  const slave = controller.openSlaveBySlot(slaveCaller, 0, consoleDesc.generation, 0)
  const w1 = controller.write(
    slaveCaller,
    slave.endpointId,
    ENCODER.encode("buffered-before-close"),
    true,
  )
  expect(w1).toEqual({ kind: "done", result: "buffered-before-close".length })

  controller.beginHostCloseAndDrain(consoleDesc.endpointId)

  // Slave writes immediately fail with -EIO even though master hold is still open for drain!
  const w2 = controller.write(slaveCaller, slave.endpointId, ENCODER.encode("after-close"), true)
  expect(w2).toEqual({ kind: "done", result: -EIO })

  // Master drains exact buffered output then hits EOF (0) even while slave hold is still open!
  const r1 = controller.read(HOST_TTY_CALLER, consoleDesc.endpointId, 1024, true, undefined, true)
  expect(r1.kind).toBe("done")
  if (r1.kind === "done") {
    expect(DECODER.decode(r1.payload)).toBe("buffered-before-close")
  }
  const r2 = controller.read(HOST_TTY_CALLER, consoleDesc.endpointId, 1024, true, undefined, true)
  expect(r2).toEqual({ kind: "done", result: 0 })

  // /dev/console now returns ENXIO (not openable).
  let err: unknown
  try {
    await devfs.lookup(GUEST_CALLER, devfs.rootInode, ENCODER.encode("console"))
  } catch (caught) {
    err = caught
  }
  expect(err).toBeInstanceOf(VfsErrnoError)
  expect((err as VfsErrnoError).errno).toBe(Errno.ENXIO)

  // Release master + slave holds and recycle slot 0 at generation 2 -> /dev/console MUST NOT rebind!
  controller.closeHold(HOST_TTY_IMAGE_KEY, consoleDesc.endpointId)
  controller.closeHold(slaveCaller.holder, slave.endpointId)
  const recycled = controller.openHostMaster(80, 24, { owner: { uid: GUEST_UID, gid: GUEST_GID } })
  expect(recycled.slot).toBe(0)
  expect(recycled.generation).toBeGreaterThan(consoleDesc.generation)
  let err2: unknown
  try {
    await devfs.lookup(GUEST_CALLER, devfs.rootInode, ENCODER.encode("console"))
  } catch (caught) {
    err2 = caught
  }
  expect(err2).toBeInstanceOf(VfsErrnoError)
  expect((err2 as VfsErrnoError).errno).toBe(Errno.ENXIO)
  // Silence unused import warning for TtyTableWriter if needed.
  expect(new TtyTableWriter(ttyTable)).toBeDefined()
})

test("PID 1 signal immunity protects init from unhandled ITIMER_REAL and POSIX timer expiry, while delivering handled timers", async () => {
  const h = createOwnerHarness(1)
  try {
    const initRow = findDirectoryProcess({ directory: h.directory, slot: -1, pid: 0 }, 1)!
    // Arm short ITIMER_REAL (10ms) with default SIGALRM disposition -> PID 1 must survive!
    expect(
      await h.request(
        h.initLane,
        encodeOwnerItimerSet(ItimerWhich.REAL, {
          intervalSec: 0n,
          intervalUsec: 0n,
          valueSec: 0n,
          valueUsec: 10_000n,
        }),
      ),
    ).toBe(0)
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(readOutcome(initRow.signals.outcome)).toBeNull()

    // Create a POSIX CLOCK_MONOTONIC timer sending SIGUSR2 (unhandled) -> PID 1 survives!
    const tidUnhandled = await h.request(
      h.initLane,
      encodeOwnerTimerCreate(TimerClock.MONOTONIC, TimerNotify.SIGNAL, Signal.SIGUSR2, 77, 0),
    )
    expect(tidUnhandled).toBeGreaterThanOrEqual(0)
    expect(
      await h.request(
        h.initLane,
        encodeOwnerTimerSettime(tidUnhandled, 0, {
          intervalSec: 0n,
          intervalNsec: 0,
          valueSec: 0n,
          valueNsec: 10_000_000,
        }),
      ),
    ).toBe(0)
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(readOutcome(initRow.signals.outcome)).toBeNull()

    // Install a handler for SIGUSR2 and arm a POSIX timer -> SIGUSR2 timer becomes pending on PID 1!
    expect(
      await h.request(
        h.initLane,
        encodeOwnerSignalDisposition(Signal.SIGUSR2, RuntimeSignalMode.HANDLE),
      ),
    ).toBe(0)
    const tidHandled = await h.request(
      h.initLane,
      encodeOwnerTimerCreate(TimerClock.MONOTONIC, TimerNotify.SIGNAL, Signal.SIGUSR2, 88, 0),
    )
    expect(tidHandled).toBeGreaterThanOrEqual(0)
    expect(
      await h.request(
        h.initLane,
        encodeOwnerTimerSettime(tidHandled, 0, {
          intervalSec: 0n,
          intervalNsec: 0,
          valueSec: 0n,
          valueNsec: 10_000_000,
        }),
      ),
    ).toBe(0)
    let pending = false
    for (let i = 0; i < 60; i++) {
      if (
        (controlLoad(initRow.signals.signalState, Signal.SIGUSR2) & SIGNAL_QUEUED_PENDING) !==
        0
      ) {
        pending = true
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(pending).toBe(true)
    expect(readOutcome(initRow.signals.outcome)).toBeNull()
  } finally {
    h.stop()
  }
})

test("VfsWasiFileSystem.syncAll reuses VfsOpcode.SYNC with fd = -1n", () => {
  const calls: Array<{ opcode: number; flags: number; arg0: bigint }> = []
  const client = {
    view: { sab: new SharedArrayBuffer(LANE_TOTAL_BYTES) },
    invokeSync(opcode: number, flags: number, arg0: bigint) {
      calls.push({ opcode, flags, arg0 })
      return { errno: 0, payload: new Uint8Array(0) }
    },
  } as unknown as ConstructorParameters<typeof VfsWasiFileSystem>[0]
  const adapter = new VfsWasiFileSystem(client)
  expect(adapter.syncAll()).toBe(0)
  expect(calls).toEqual([{ opcode: VfsOpcode.SYNC, flags: 0, arg0: -1n }])
})

test("checkAdmittedIdentity tolerates concurrent reparenting to PID 1 in boot mode and still rejects mismatches in library mode", () => {
  const boot = createOwnerHarness(1)
  try {
    const mid = boot.spawnRow(1, "process")
    const orphan = boot.spawnRow(mid.pid, "process")
    const captured = directoryState({
      directory: boot.directory,
      slot: orphan.slot,
      pid: orphan.pid,
    })
    expect(captured.parentPid).toBe(mid.pid)
    expect(captured.processIdentity.parentPid).toBe(mid.pid)

    // Midparent exits and reparents orphan to PID 1 BEFORE supervisor admits orphan's reservation.
    const midRow = directoryState({ directory: boot.directory, slot: mid.slot, pid: mid.pid })
    claimOutcome(midRow.signals.outcome, { kind: ProcessExitKind.EXITED, code: 0 })
    boot.confirm(mid.slot, mid.pid)

    const admitted = checkAdmittedIdentity(
      captured.parentPid,
      { executable: "/bin/orphan", argv: ["/bin/orphan"], env: {}, cwd: "/", job: -1, fds: [] },
      {
        pid: captured.pid,
        processIdentity: captured.processIdentity,
        nativeReturn: () => {},
        observation: {
          kind: NodeKinds.DIRECTORY,
          directory: boot.directory,
          slot: orphan.slot,
          pid: orphan.pid,
          lifetime: new SharedArrayBuffer(16),
        },
        job: captured.job,
        controlParent: captured.parentPid,
        rootPid: 1,
        ...captured.signals,
      },
    )
    expect(admitted.parentPid).toBe(1)
    expect(admitted.processIdentity).toEqual({ pid: orphan.pid, parentPid: 1 })
  } finally {
    boot.stop()
  }

  const lib = createOwnerHarness(0)
  try {
    const child = lib.spawnRow(1, "process")
    const captured = directoryState({ directory: lib.directory, slot: child.slot, pid: child.pid })
    expect(() =>
      checkAdmittedIdentity(
        999,
        { executable: "/bin/child", argv: ["/bin/child"], env: {}, cwd: "/", job: -1, fds: [] },
        {
          pid: captured.pid,
          processIdentity: { pid: captured.pid, parentPid: 999 },
          nativeReturn: () => {},
          observation: {
            kind: NodeKinds.DIRECTORY,
            directory: lib.directory,
            slot: child.slot,
            pid: child.pid,
            lifetime: new SharedArrayBuffer(16),
          },
          job: captured.job,
          controlParent: 1,
          rootPid: 1,
          ...captured.signals,
        },
      ),
    ).toThrow(/admitted process identity conflicts with published row/)
  } finally {
    lib.stop()
  }
})

test("orphan created by a thread member updates wait parent (ProcessRow.PARENT) to PID 1 while keeping thread execution links", () => {
  const h = createOwnerHarness(1)
  try {
    const parent = h.spawnRow(1, "process")
    const thread = h.spawnRow(parent.pid, "thread", parent.job)
    const child = h.spawnRow(thread.pid, "process")
    const childThread = h.spawnRow(child.pid, "thread", child.job)

    const beforeChild = directoryState({ directory: h.directory, slot: child.slot, pid: child.pid })
    expect(beforeChild.parentPid).toBe(thread.pid)
    expect(beforeChild.processIdentity).toEqual({ pid: child.pid, parentPid: parent.pid })

    // Thread exits while parent is still alive: child is not yet orphaned.
    const threadRow = directoryState({
      directory: h.directory,
      slot: thread.slot,
      pid: thread.pid,
    })
    claimOutcome(threadRow.signals.outcome, { kind: ProcessExitKind.EXITED, code: 0 })
    h.confirm(thread.slot, thread.pid)
    const afterThread = directoryState({ directory: h.directory, slot: child.slot, pid: child.pid })
    expect(afterThread.processIdentity.parentPid).toBe(parent.pid)

    // Parent exits: child's wait parent AND logical parent both become 1, while child's own thread
    // keeps its execution link to child and gets logical parent 1.
    const parentRow = directoryState({
      directory: h.directory,
      slot: parent.slot,
      pid: parent.pid,
    })
    claimOutcome(parentRow.signals.outcome, { kind: ProcessExitKind.EXITED, code: 0 })
    h.confirm(parent.slot, parent.pid)

    const afterChild = directoryState({ directory: h.directory, slot: child.slot, pid: child.pid })
    expect(afterChild.parentPid).toBe(1)
    expect(afterChild.processIdentity).toEqual({ pid: child.pid, parentPid: 1 })
    const afterChildThread = directoryState({
      directory: h.directory,
      slot: childThread.slot,
      pid: childThread.pid,
    })
    expect(afterChildThread.parentPid).toBe(child.pid)
    expect(afterChildThread.processIdentity).toEqual({ pid: child.pid, parentPid: 1 })
  } finally {
    h.stop()
  }
})

test("protected createRaiseSigpipe never kills PID 1 under concurrent SIG_IGN/SIG_DFL disposition updates", async () => {
  const h = createOwnerHarness(1)
  try {
    const initRow = directoryState({
      directory: h.directory,
      slot: h.rootSlot,
      pid: h.rootPid,
    })
    let fatalChecks = 0
    let dispatched = 0
    const raiseSigpipe = createRaiseSigpipe({
      signalClaim: SignalClaim.MAIN,
      signalView: {
        signals: initRow.signals,
        physicalOutcome: initRow.signals.outcome,
        physicalInterrupt: initRow.signals.interrupt,
        spawnDiagnostic: "",
      },
      isProtectedInit: () => true,
      defaultSignal: () => {
        throw new Error("protected PID 1 must not invoke defaultSignal on SIGPIPE")
      },
      checkFatal: () => {
        fatalChecks++
      },
      signalDispatcher: {
        dispatchPendingSignals: () => {
          dispatched++
        },
      } as unknown as SignalDispatcher,
    })

    const syncSab = new SharedArrayBuffer(12)
    const sync = new Int32Array(syncSab)
    const workerCode = `
      self.onmessage = ({ data }) => {
        const cells = new Int32Array(data.buffer, data.byteOffset, data.length)
        const sync = new Int32Array(data.syncSab)
        const sig = data.sig
        Atomics.store(sync, 0, 1)
        let i = 0
        while (Atomics.load(sync, 2) === 0 || i < data.minIterations) {
          const mode = (i & 1) === 0 ? ${SignalDisposition.IGNORE} : ${SignalDisposition.DEFAULT}
          for (;;) {
            const prev = Atomics.load(cells, sig)
            const next = (prev & ~3) | mode
            if (Atomics.compareExchange(cells, sig, prev, next) === prev) break
          }
          i++
        }
        Atomics.store(sync, 1, i)
      }
    `
    const blobUrl = URL.createObjectURL(new Blob([workerCode], { type: "text/javascript" }))
    const racer = new Worker(blobUrl)
    try {
      const cells = initRow.signals.signalState
      racer.postMessage({
        buffer: cells.buffer,
        byteOffset: cells.byteOffset,
        length: cells.length,
        syncSab,
        sig: Signal.SIGPIPE,
        minIterations: 20_000,
      })
      while (Atomics.load(sync, 0) === 0) {
        await new Promise((resolve) => setTimeout(resolve, 1))
      }
      let raised = 0
      for (let i = 0; i < 20_000; i++) {
        raiseSigpipe()
        raised++
      }
      Atomics.store(sync, 2, 1)
      while (Atomics.load(sync, 1) === 0) {
        raiseSigpipe()
        raised++
        await new Promise((resolve) => setTimeout(resolve, 1))
      }
      expect(raised).toBeGreaterThanOrEqual(20_000)
      expect(Atomics.load(sync, 1)).toBeGreaterThanOrEqual(20_000)
      expect(readOutcome(initRow.signals.outcome)).toBeNull()
      expect(fatalChecks).toBe(0)
    } finally {
      racer.terminate()
      URL.revokeObjectURL(blobUrl)
    }

    // Verify installed SIGPIPE handler still dispatches on protected PID 1.
    setSignalDisposition(initRow.signals.signalState, Signal.SIGPIPE, SignalDisposition.HANDLE)
    raiseSigpipe()
    expect(dispatched).toBeGreaterThanOrEqual(1)
    expect(readOutcome(initRow.signals.outcome)).toBeNull()
  } finally {
    h.stop()
  }
})

test("retired thread rows in a 32-slot boot directory are collected in both exit orders without exhausting slots", () => {
  const h = createOwnerHarness(1)
  try {
    // Run 40 cycles (> 32 directory slots): alternating Order A (thread exits before parent)
    // and Order B (parent exits before thread), reaping each process leader.
    for (let cycle = 0; cycle < 40; cycle++) {
      const parent = h.spawnRow(1, "process", h.rootJob)
      const thread = h.spawnRow(parent.pid, "thread", parent.job)
      const parentRow = directoryState({
        directory: h.directory,
        slot: parent.slot,
        pid: parent.pid,
      })
      const threadRow = directoryState({
        directory: h.directory,
        slot: thread.slot,
        pid: thread.pid,
      })

      if ((cycle & 1) === 0) {
        // Order A: thread confirms while parent is alive, then parent confirms and sweeps thread.
        claimOutcome(threadRow.signals.outcome, { kind: ProcessExitKind.EXITED, code: 0 })
        const threadConfirm = h.confirm(thread.slot, thread.pid)
        returnDirectoryProcess({ directory: h.directory, slot: thread.slot, pid: thread.pid })
        expect(threadConfirm.autoReaped).toBe(false)

        claimOutcome(parentRow.signals.outcome, { kind: ProcessExitKind.EXITED, code: 0 })
        const parentConfirm = h.confirm(parent.slot, parent.pid)
        returnDirectoryProcess({ directory: h.directory, slot: parent.slot, pid: parent.pid })
        expect(parentConfirm.adoptedAutoReaped).toContainEqual({
          pid: thread.pid,
          job: thread.job,
        })
        collectDirectoryProcess({ directory: h.directory, slot: parent.slot, pid: parent.pid })
      } else {
        // Order B: parent confirms and is reaped while thread is live, then thread auto-reaps.
        claimOutcome(parentRow.signals.outcome, { kind: ProcessExitKind.EXITED, code: 0 })
        h.confirm(parent.slot, parent.pid)
        returnDirectoryProcess({ directory: h.directory, slot: parent.slot, pid: parent.pid })
        collectDirectoryProcess({ directory: h.directory, slot: parent.slot, pid: parent.pid })

        claimOutcome(threadRow.signals.outcome, { kind: ProcessExitKind.EXITED, code: 0 })
        const threadConfirm = h.confirm(thread.slot, thread.pid)
        returnDirectoryProcess({ directory: h.directory, slot: thread.slot, pid: thread.pid })
        expect(threadConfirm.autoReaped).toBe(true)
      }
    }

    const remaining = Array.from(directoryProcesses(h.directory))
    expect(remaining.map((row) => row.pid)).toEqual([1])
  } finally {
    h.stop()
  }
})

test("surviving own-memory init thread calling reboot(RB_POWER_OFF) after leader claimed exit 42 returns -EBUSY and preserves exit 42", async () => {
  const h = createOwnerHarness(1)
  try {
    const initThread = h.spawnRow(1, "thread", h.rootJob)
    const initThreadRow = directoryState({
      directory: h.directory,
      slot: initThread.slot,
      pid: initThread.pid,
    })
    expect(initThreadRow.processIdentity.pid).toBe(1)
    expect(initThreadRow.pid).not.toBe(1)

    // Leader claims exit 42 before confirmation; live init thread tries RB_POWER_OFF.
    const initRow = directoryState({ directory: h.directory, slot: h.rootSlot, pid: h.rootPid })
    claimOutcome(initRow.signals.outcome, { kind: ProcessExitKind.EXITED, code: 42 })

    const rc = await h.request(initThread.lane, encodeOwnerReboot(RebootCommand.POWER_OFF))
    expect(rc).toBe(-EBUSY)

    const transitions = h.messages.filter((m) => m.type === OwnerPageType.BOOT_TRANSITION)
    expect(transitions).toHaveLength(1)
    expect(transitions[0]?.outcome).toEqual({
      kind: BootOutcomeKind.INIT_EXITED,
      exit: { kind: ProcessExitKind.EXITED, code: 42, status: 42 },
    })
  } finally {
    h.stop()
  }
})

test("adoptSpawn inherits commandGraphics from booted PID 1 into children and descendants while keeping library roots isolated", async () => {
  const active = () => true
  const grantedById = new Map<number, { readonly id: number; active(): boolean }>([
    [7, { id: 7, active }],
    [9, { id: 9, active }],
  ])
  const makeHarness = (reaperPid: number) => {
    const h = createOwnerHarness(reaperPid)
    const table = new ProcessTable()
    const registry = new ExecutableRegistry()
    const initModule = new WebAssembly.Module(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0]))
    registry.register("/sbin/init", {
      adapter: "preview1",
      module: initModule,
    })
    const { supervisor } = createWiredSupervisor({
      table,
      registry,
      commandGraphics: (_rootPid, id) => grantedById.get(id),
      launch: () => ({
        terminate() {},
      }),
    })
    const makeObservation = (slot: number, pid: number) => ({
      kind: ObservationSourceKind.DIRECTORY,
      directory: h.directory,
      slot,
      pid,
      lifetime: createDirectoryLifetime(h.directory, pid),
    })
    const rootState = directoryState({ directory: h.directory, slot: h.rootSlot, pid: h.rootPid })
    const rootPid = supervisor.createRoot({
      pid: rootState.pid,
      cwd: "/",
      job: rootState.job,
      observation: makeObservation(h.rootSlot, rootState.pid),
      ...rootState.signals,
    })
    const adoptRow = (parentPid: number, executable: string, hostGraphics?: number) => {
      const spawned = h.spawnRow(parentPid, "process", h.rootJob)
      const state = directoryState({ directory: h.directory, slot: spawned.slot, pid: spawned.pid })
      return supervisor.reserveAdmittedSpawn(
        parentPid,
        {
          executable,
          argv: [executable],
          env: {},
          cwd: "/",
          job: h.rootJob,
          fds: [],
          ...(hostGraphics === undefined ? {} : { hostGraphics }),
        },
        {
          pid: state.pid,
          processIdentity: state.processIdentity,
          nativeReturn() {},
          observation: makeObservation(spawned.slot, state.pid),
          job: state.job,
          controlParent: controlLoad(state.controlParent),
          rootPid: state.rootPid,
          ...state.signals,
        },
        directoryJobIdentity(state),
        {
          finalizer: new SpawnFinalizer({
            publishNativeReturn() {},
            settleStamp() {},
            untrack() {},
          }),
          confirmDirect() {},
        },
      )
    }
    return { h, table, supervisor, rootPid, adoptRow }
  }

  const boot = makeHarness(1)
  const lib = makeHarness(0)
  try {
    // 1. Booted PID 1 with commandGraphics(7): direct child and grandchild inherit id 7.
    await boot.supervisor.startRoot(
      boot.rootPid,
      { executable: "/sbin/init", argv: ["/sbin/init"], env: {}, cwd: "/", job: 1, fds: [] },
      undefined,
      grantedById.get(7),
    )
    const childPid = boot.adoptRow(boot.rootPid, "/bin/bash")
    const grandchildPid = boot.adoptRow(childPid, "/usr/bin/gl-demo")
    expect(boot.table.require(boot.rootPid).commandGraphics?.id).toBe(7)
    expect(boot.table.require(childPid).commandGraphics?.id).toBe(7)
    expect(boot.table.require(grandchildPid).commandGraphics?.id).toBe(7)

    // 2. Library synthetic root (no commandGraphics on root): opt-in hostGraphics works, omitted stays undefined.
    const optedInPid = lib.adoptRow(lib.rootPid, "/usr/bin/gl-demo", 9)
    const plainPid = lib.adoptRow(lib.rootPid, "/bin/sh")
    expect(lib.table.require(optedInPid).commandGraphics?.id).toBe(9)
    expect(lib.table.require(plainPid).commandGraphics).toBeUndefined()
  } finally {
    await boot.supervisor.dispose()
    await lib.supervisor.dispose()
    boot.h.stop()
    lib.h.stop()
  }
})
