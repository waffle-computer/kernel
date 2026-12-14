import { expect, test } from "bun:test"
import { createRuntimeTerminalCodec } from "../browser/runtime-terminals.js"
import { EAGAIN, EIO } from "../core/control/errno.js"
import { FDFLAG_APPEND, FDFLAG_NONBLOCK } from "../core/fd-flags.js"
import {
  RIGHT_FD_FDSTAT_SET_FLAGS,
  RIGHT_FD_READ,
  RIGHT_FD_SEEK,
  RIGHT_FD_TELL,
  RIGHT_FD_WRITE,
} from "../core/rights.js"
import { SyntheticFile, syntheticFileText } from "../core/synthetic-files.js"
import { SyntheticKind } from "../core/synthetic-names.js"
import { directoryState } from "../proc/directory.js"
import { createFilesystemDescriptorCodec } from "../proc/filesystem-codec.js"
import {
  type CommittedResource,
  joinSpawnResources,
  splitSpawnResources,
} from "../proc/owner/attachment.js"
import { exportExactSpawnBindings } from "../proc/owner/exact-bindings.js"
import { reserveForkChild } from "../proc/owner/fork.js"
import type { LaneKernel } from "../proc/owner/kernel-lane.js"
import { OwnerControlType } from "../proc/owner/message-types.js"
import { ResourceKind } from "../proc/owner/resource-kind.js"
import {
  checkedRequest,
  materializeStagedBindings,
  prepareSpawnResources,
  runStagePhase,
  type OwnerImage,
  type PreparedStage,
} from "../proc/owner/spawn.js"
import { TtyController } from "../proc/tty/controller.js"
import type { TtyEndpoint } from "../proc/tty/endpoint.js"
import { installRelayedTerminals } from "../proc/tty/relayed.js"
import { TtyRole } from "../proc/tty/table.js"
import { JobLifetime, ProcessErrno, ProcessError } from "../proc/types.js"
import { createWorkerPipeCodec, isWorkerTtyDescriptorToken } from "../proc/worker-pipes.js"
import { StageForkResourceKind } from "../vfs/kernel/process-table.js"
import { IdentityCounter } from "../vfs/transport/lane-layout.js"
import { withForkLane } from "./fixtures/continuation-stage.js"
import { createKernelLane } from "./fixtures/kernel-lane.js"
import { fdstatLane, openLane, RelayLaneOp, relayLanePreview1 } from "./fixtures/relay-lane-ops.js"
import {
  eventually,
  LANES_ROOT,
  TEST_CAP_MS,
  writeText,
  type ReadResult,
} from "./fixtures/relay-lanes.js"
import { makeS2a2OwnerEnv } from "./fixtures/s2a2-harness.js"
import { withTtyLanes, type TtyLanes } from "./fixtures/tty-lanes.js"

const FORK_SNAPSHOT = { dropCloexec: false, forkSnapshot: true } as const
const NULL_RIGHTS = RIGHT_FD_READ | RIGHT_FD_WRITE | RIGHT_FD_FDSTAT_SET_FLAGS
const HOSTS_RIGHTS = RIGHT_FD_READ | RIGHT_FD_SEEK | RIGHT_FD_TELL | RIGHT_FD_FDSTAT_SET_FLAGS
const HOSTS = SyntheticFile.HOSTS

async function resolveStagedCellsMap(
  lanes: TtyLanes,
  resources: readonly CommittedResource[],
): Promise<Map<string, SharedArrayBuffer>> {
  const resolved = new Map<string, SharedArrayBuffer>()
  for (const resource of resources) {
    let ref: { readonly id: string; readonly installer: number } | undefined
    if (resource.kind === ResourceKind.SYNTHETIC_FILE_STAGED) ref = resource.cursor
    else if (resource.kind === ResourceKind.TTY_STAGED) ref = resource.flags
    if (!ref) continue
    const cell = await lanes.cells.cell(ref.id, ref.installer)
    if (cell) resolved.set(`${ref.installer}:${ref.id}`, cell)
  }
  return resolved
}

function seedMirroredTty(
  ttys: TtyController,
  image: OwnerImage,
  rootPid: number,
): ReturnType<TtyController["openPtmx"]> {
  return ttys.openPtmx(
    {
      imageKey: image.key,
      holder: image.holder,
      pid: rootPid,
      logicalPid: rootPid,
      pgid: rootPid,
      sid: rootPid,
      uid: 0,
      gid: 0,
    },
    0,
  )
}

function snapshotHost(kernel: LaneKernel) {
  return {
    kernel,
    launch() {
      throw new Error("unexpected launch")
    },
    report(error: unknown) {
      throw error
    },
  }
}

function openWithFlags(lanes: TtyLanes, path: string, rights: bigint, fdflags: number): number {
  const result = openLane(lanes.a, path.replace(/^\//, ""), { rights, fdflags })
  expect(result.errno).toBe(0)
  return result.fd
}

function exportForkReserve(
  lane: TtyLanes["a"],
  pid: number,
  stage: { readonly dropCloexec?: boolean; readonly forkSnapshot?: boolean },
) {
  const descriptors = lane.wasi.descriptors
  const codec = createRuntimeTerminalCodec({
    descriptors,
    fallback: createWorkerPipeCodec({
      fallback: createFilesystemDescriptorCodec(lane.fs),
    }),
  })
  const exported = exportExactSpawnBindings(descriptors, undefined, codec, pid, stage)
  const { resources, launchData, attachment } = splitSpawnResources(exported.resources, undefined)
  const request = checkedRequest({
    executable: "/bin/sh",
    argv: ["sh"],
    env: {},
    cwd: "/",
    fds: [],
    job: 1,
    exactDescriptors: true,
    bindings: exported.bindings,
    resources,
    launchData,
  })
  return { exported, request, attachment }
}

/**
 * Owner image backed by `TtyController` seeded with transfers retained from `lanes.owner`,
 * exercising `commitExactResources`'s `deferred-tty` and `deferred-tty-staged` branches directly.
 */
function makeOwnerMirroringLanes(lanes: TtyLanes): {
  readonly image: OwnerImage
  readonly root: ReturnType<typeof makeS2a2OwnerEnv>["root"]
  readonly ttys: TtyController
  readonly transfers: number[]
} {
  let nextTransferId = 1
  const env = makeS2a2OwnerEnv({ contextKey: lanes.identity.contextKey })
  const ttys = new TtyController(env.image.root.ttyTable, {
    signalGroup() {},
    signalSessionLeader() {},
    hasLiveGroupInSession: () => false,
    isSigttouIgnoredOrBlocked: () => false,
    allocateTransferId: () => nextTransferId++,
    resolveCaller: () => undefined,
  })
  const transfers: number[] = []
  const image: OwnerImage = {
    ...env.image,
    root: {
      ...env.image.root,
      machineId: lanes.a.fs.machineId,
      ttys: {
        ...ttys,
        retainTransfer(_holder: number, endpointId: number) {
          const retained = ttys.retainTransfer(env.image.holder, endpointId)
          transfers.push(retained.transferId)
          return retained
        },
        releaseTransfer(transferId: number) {
          ttys.releaseTransfer(transferId)
        },
      } as TtyController,
    },
  }
  return { image, root: env.root, ttys, transfers }
}

/**
 * Exercise both TTY close orderings around an authoritative fork cut while pipe inheritance is
 * suspended on a delayed pipe mapping:
 * - Closing the last PTY master AFTER the cut (while `inheritHolds` is waiting on the pipe notice)
 *   keeps the source terminal hold pinned until transfer/publish (or rollback), so retaining the
 *   child transfer succeeds without EBADF and publishing releases the parent's deferred hold.
 * - Closing the last PTY master BEFORE the cut omits the slot cleanly without retry.
 */
async function exerciseDelayedPipeTtyCloseAfterCutCommit(lanes: TtyLanes) {
  const pty = lanes.openPty()
  const held = lanes.holdNotices()
  const { read: pipeRead, write: pipeWrite, controller } = lanes.pipe()
  let childContextKey = 0
  let attached: Awaited<ReturnType<TtyLanes["sharedFs"]["attachSpawned"]>> | undefined
  let releasedTransfer: number | undefined
  try {
    await withForkLane(lanes.sharedFs, lanes.identity, async (kernel, baseRequest) => {
      childContextKey = baseRequest.childContextKey
      const staging = kernel.stageContext({ ...baseRequest, forkSnapshot: true })
      // Wait until `inheritHolds` is actively suspended on the held pipe mapping.
      await eventually(() => lanes.mapped.length, 1)

      // Parent closes the last master fd AFTER the synchronous cut, while inheritance is suspended.
      expect(lanes.a.call("fd_close", pty.master)).toBe(0)
      await lanes.owner.settled()
      // Source terminal hold remains pinned until publish/rollback: no hangup, no premature release.
      expect(lanes.releasedTerminals).toEqual([])
      expect(lanes.terminals.readSlot(pty.slot).slave.hangup).toBe(false)

      held.deliver()
      const staged = await staging
      const masterSlot = staged.forkSlots!.find((slot) => slot.fd === pty.master)
      expect(masterSlot).toBeDefined()
      expect(masterSlot!.resource).toMatchObject({
        kind: StageForkResourceKind.TTY,
        endpointId: pty.masterId,
        role: "master",
      })
      expect(staged.forkSlots!.some((slot) => slot.fd === pipeRead)).toBe(true)
      expect(staged.forkSlots!.some((slot) => slot.fd === pipeWrite)).toBe(true)

      // Retaining the child's transfer on the real process owner succeeds (never EBADF).
      const transfer = await lanes.retainRecordForExec(pty.masterId)
      expect(transfer).toBeDefined()
      expect(transfer!.endpointId).toBe(pty.masterId)
      releasedTransfer = transfer!.transferId

      // Publishing the child unpins the fork terminal hold so the parent's closed hold retires.
      attached = await lanes.sharedFs.attachSpawned(lanes.identity, {
        contextKey: childContextKey,
        parentContextKey: lanes.identity.contextKey,
        parentCaller: lanes.identity.caller,
        task: baseRequest.task,
        cloned: true,
      })
      attached.publish()
      await eventually(() => lanes.releasedTerminals.length, 1)
      expect(lanes.releasedTerminals[0]![0]).toBe(pty.masterId)
      await lanes.owner.settled()
      // Child's retained transfer keeps the PTY master alive (no slave hangup yet).
      expect(lanes.terminals.readSlot(pty.slot).slave.hangup).toBe(false)
      expect(lanes.terminals.readSlot(pty.slot).live).toBe(true)

      // Releasing the child's transfer hangs up the slave, and closing the slave ends the pair.
      lanes.owner.send({
        type: OwnerControlType.TTY_RELEASE_TRANSFER,
        root: LANES_ROOT,
        transferId: releasedTransfer,
      })
      releasedTransfer = undefined
      await lanes.owner.settled()
      expect(lanes.terminals.readSlot(pty.slot).slave.hangup).toBe(true)
      expect(lanes.a.call("fd_close", pty.slave)).toBe(0)
      await lanes.owner.settled()
      expect(lanes.terminals.readSlot(pty.slot).live).toBe(false)
      expect(lanes.owner.faults).toEqual([])
    })
  } finally {
    if (releasedTransfer !== undefined) {
      lanes.owner.send({
        type: OwnerControlType.TTY_RELEASE_TRANSFER,
        root: LANES_ROOT,
        transferId: releasedTransfer,
      })
    }
    if (attached) await attached.rollback().catch(() => {})
    lanes.a.call("fd_close", pipeRead)
    lanes.a.call("fd_close", pipeWrite)
    controller.dispose()
  }
}

async function exerciseDelayedPipeTtyCloseAfterCutRollback(lanes: TtyLanes) {
  const pty = lanes.openPty()
  const held = lanes.holdNotices()
  const { read: pipeRead, write: pipeWrite, controller } = lanes.pipe()
  try {
    await withForkLane(lanes.sharedFs, lanes.identity, async (kernel, baseRequest) => {
      const staging = kernel.stageContext({ ...baseRequest, forkSnapshot: true })
      await eventually(() => lanes.mapped.length, 1)

      expect(lanes.a.call("fd_close", pty.master)).toBe(0)
      await lanes.owner.settled()
      expect(lanes.releasedTerminals).toEqual([])
      expect(lanes.terminals.readSlot(pty.slot).slave.hangup).toBe(false)

      held.deliver()
      await staging
      // Rollback unpins the fork terminal hold so the parent's deferred release fires cleanly.
      await kernel.retireStagedContext(baseRequest.childContextKey)
      await eventually(() => lanes.releasedTerminals.length, 1)
      await lanes.owner.settled()
      expect(lanes.terminals.readSlot(pty.slot).slave.hangup).toBe(true)

      expect(lanes.a.call("fd_close", pty.slave)).toBe(0)
      await lanes.owner.settled()
      expect(lanes.terminals.readSlot(pty.slot).live).toBe(false)
      expect(lanes.owner.faults).toEqual([])
    })
  } finally {
    lanes.a.call("fd_close", pipeRead)
    lanes.a.call("fd_close", pipeWrite)
    controller.dispose()
  }
}

async function exerciseDelayedPipeTtyCloseBeforeCut(lanes: TtyLanes) {
  const pty = lanes.openPty()
  const held = lanes.holdNotices()
  const { read: pipeRead, write: pipeWrite, controller } = lanes.pipe()
  try {
    // Parent closes the last master fd BEFORE the cut.
    expect(lanes.a.call("fd_close", pty.master)).toBe(0)
    await lanes.owner.settled()
    expect(lanes.terminals.readSlot(pty.slot).slave.hangup).toBe(true)

    await withForkLane(lanes.sharedFs, lanes.identity, async (kernel, baseRequest) => {
      const staging = kernel.stageContext({ ...baseRequest, forkSnapshot: true })
      await eventually(() => lanes.mapped.length, 1)
      held.deliver()
      const staged = await staging
      // Master is omitted cleanly with zero retry; slave and pipe ends survive.
      expect(staged.forkSlots!.some((slot) => slot.fd === pty.master)).toBe(false)
      expect(staged.forkSlots!.some((slot) => slot.fd === pty.slave)).toBe(true)
      expect(staged.forkSlots!.some((slot) => slot.fd === pipeRead)).toBe(true)
      await kernel.retireStagedContext(baseRequest.childContextKey)
    })
    expect(lanes.a.call("fd_close", pty.slave)).toBe(0)
    await lanes.owner.settled()
    expect(lanes.terminals.readSlot(pty.slot).live).toBe(false)
    expect(lanes.owner.faults).toEqual([])
  } finally {
    lanes.a.call("fd_close", pipeRead)
    lanes.a.call("fd_close", pipeWrite)
    controller.dispose()
  }
}

test(
  "closing a PTY master after the fork cut during delayed pipe mapping keeps the transfer valid until publish",
  () => withTtyLanes(exerciseDelayedPipeTtyCloseAfterCutCommit),
  TEST_CAP_MS,
)

test(
  "rolling back a fork after a post-cut PTY master close releases the pinned terminal hold cleanly",
  () => withTtyLanes(exerciseDelayedPipeTtyCloseAfterCutRollback),
  TEST_CAP_MS,
)

test(
  "closing a PTY master before the fork cut omits it cleanly even with delayed pipe mapping",
  () => withTtyLanes(exerciseDelayedPipeTtyCloseBeforeCut),
  TEST_CAP_MS,
)

/**
 * Exercise live `FDFLAG_NONBLOCK` propagation exclusively via real WASI `path_open` and
 * `fd_fdstat_set_flags` calls (never mutating kernel OFD flags directly) across `/dev/null`,
 * `/etc/hosts` (matched and unmatched), and PTY masters (matched and sibling-opened), proving
 * child tokens observe `FDFLAG_NONBLOCK` (`4`) and share the live TTY flags cell.
 */
async function exerciseLiveWasiDeviceAndTtyFlags(lanes: TtyLanes) {
  for (const fd of [0, 1, 2]) expect(lanes.a.call("fd_close", fd)).toBe(0)
  // 1. Open /dev/null and /etc/hosts with FDFLAG_APPEND | FDFLAG_NONBLOCK (5) via real WASI path_open.
  const deviceAppendNonblock = FDFLAG_APPEND | FDFLAG_NONBLOCK
  const nullNonblock = openWithFlags(lanes, "/dev/null", NULL_RIGHTS, deviceAppendNonblock)
  const hostsNonblock = openWithFlags(lanes, `/etc/${HOSTS}`, HOSTS_RIGHTS, deviceAppendNonblock)
  expect(fdstatLane(lanes.a, nullNonblock)).toMatchObject({
    errno: 0,
    fdflags: deviceAppendNonblock,
  })
  expect(fdstatLane(lanes.a, hostsNonblock)).toMatchObject({
    errno: 0,
    fdflags: deviceAppendNonblock,
  })
  // 2. Open /etc/hosts with blocking flags at reserve time, then flip to NONBLOCK via fd_fdstat_set_flags.
  const hostsMutated = openWithFlags(lanes, `/etc/${HOSTS}`, HOSTS_RIGHTS, 0)
  // 3. Open a PTY before reserve (matched) and mutate master via real WASI fd_fdstat_set_flags.
  const matchedPty = lanes.openPty()

  const { image, root, ttys } = makeOwnerMirroringLanes(lanes)
  const childUnit = reserveForkChild(image.root)
  const { request, attachment } = exportForkReserve(lanes.a, childUnit.pid, FORK_SNAPSHOT)

  // Post-reserve mutations via real WASI fd_fdstat_set_flags (no direct kernel flag mutation):
  expect(lanes.a.call("fd_fdstat_set_flags", hostsMutated, FDFLAG_NONBLOCK)).toBe(0)
  expect(lanes.a.call("fd_fdstat_set_flags", matchedPty.master, FDFLAG_NONBLOCK)).toBe(0)
  // Sibling/post-reserve opens via real WASI path_open and openPty + fd_fdstat_set_flags:
  const lateNull = openWithFlags(lanes, "/dev/null", NULL_RIGHTS, FDFLAG_NONBLOCK)
  const lateHosts = openWithFlags(lanes, `/etc/${HOSTS}`, HOSTS_RIGHTS, FDFLAG_NONBLOCK)
  const latePty = lanes.openPty()
  expect(lanes.a.call("fd_fdstat_set_flags", latePty.master, FDFLAG_NONBLOCK)).toBe(0)
  // Sibling thread Lane B also observes live APPEND | NONBLOCK on adopted devices and NONBLOCK on TTY.
  expect(await lanes.b.run(RelayLaneOp.FDSTAT, nullNonblock)).toMatchObject({
    errno: 0,
    fdflags: deviceAppendNonblock,
  })
  expect(await lanes.b.run(RelayLaneOp.FDSTAT, hostsNonblock)).toMatchObject({
    errno: 0,
    fdflags: deviceAppendNonblock,
  })
  expect(await lanes.b.run(RelayLaneOp.FDSTAT, hostsMutated)).toMatchObject({
    errno: 0,
    fdflags: FDFLAG_NONBLOCK,
  })
  expect(await lanes.b.run(RelayLaneOp.FDSTAT, latePty.master)).toMatchObject({
    errno: 0,
    fdflags: FDFLAG_NONBLOCK,
  })

  // Confirm matched and late TTY endpoints share live cell updates across lanes.
  const lateMasterEndpoint = lanes.a.wasi.descriptors.get(latePty.master)!.resource as TtyEndpoint
  const matchedMasterEndpoint = lanes.a.wasi.descriptors.get(matchedPty.master)!
    .resource as TtyEndpoint
  expect(lateMasterEndpoint.fdflags).toBe(FDFLAG_NONBLOCK)
  expect(matchedMasterEndpoint.fdflags).toBe(FDFLAG_NONBLOCK)

  // Map real owner transfers for the TTYs in the mirrored TtyController.
  const retainById = new Map<number, ReturnType<typeof seedMirroredTty>>()
  for (const id of [matchedPty.masterId, matchedPty.slaveId, latePty.masterId, latePty.slaveId]) {
    retainById.set(id, seedMirroredTty(ttys, image, root.pid))
  }
  const ownerImage: OwnerImage = {
    ...image,
    root: {
      ...image.root,
      ttys: {
        ...ttys,
        retainTransfer(holder: number, endpointId: number) {
          const seeded = retainById.get(endpointId)
          if (!seeded) throw new ProcessError(ProcessErrno.BADF, "unknown endpoint")
          return ttys.retainTransfer(holder, seeded.endpointId)
        },
      } as TtyController,
    },
  }

  await withForkLane(lanes.sharedFs, lanes.identity, async (kernel, baseRequest) => {
    Atomics.store(
      new Int32Array(ownerImage.root.vfsAllocator),
      IdentityCounter.NEXT_CONTEXT,
      baseRequest.childContextKey,
    )
    const prepared = prepareSpawnResources(
      ownerImage,
      childUnit.pid,
      directoryState(root).job,
      JobLifetime.INDEPENDENT,
      "process",
      "/",
      undefined,
      request,
      { deferValidation: true },
    )
    const stage: PreparedStage = {}
    await runStagePhase(
      ownerImage,
      prepared,
      undefined,
      true,
      snapshotHost(kernel),
      stage,
      FORK_SNAPSHOT,
    )

    // Verify raw snapshot slots report live APPEND | NONBLOCK (5) and NONBLOCK (4), never 0.
    const slotOf = (fd: number) => stage.staged!.forkSlots!.find((slot) => slot.fd === fd)!
    expect(slotOf(nullNonblock).fdflags).toBe(deviceAppendNonblock)
    expect(slotOf(lateNull).fdflags).toBe(FDFLAG_NONBLOCK)
    expect(slotOf(hostsNonblock).fdflags).toBe(deviceAppendNonblock)
    expect(slotOf(hostsMutated).fdflags).toBe(FDFLAG_NONBLOCK)
    expect(slotOf(lateHosts).fdflags).toBe(FDFLAG_NONBLOCK)
    expect(slotOf(matchedPty.master).fdflags).toBe(FDFLAG_NONBLOCK)
    expect(slotOf(latePty.master).fdflags).toBe(FDFLAG_NONBLOCK)
    expect(slotOf(latePty.master).resource).toMatchObject({
      kind: StageForkResourceKind.TTY,
      endpointId: latePty.masterId,
    })

    const { bindings, resources } = materializeStagedBindings(ownerImage, prepared, stage)
    // Resolve every staged cell (synthetic offsets and TTY fdflags cells) from ServedCells.
    const resolvedCells = await resolveStagedCellsMap(lanes, resources as CommittedResource[])
    const joined = joinSpawnResources(
      resources as CommittedResource[],
      attachment,
      () => {
        throw new Error("unexpected pipe bind")
      },
      bindings,
      (ref) => resolvedCells.get(`${ref.installer}:${ref.id}`),
    )
    const tokenOf = (fd: number) => {
      const binding = bindings.find((entry) => entry.fd === fd)
      expect(binding).toBeDefined()
      return joined[binding!.reference] as Record<string, unknown>
    }

    expect(tokenOf(nullNonblock)).toEqual({
      kind: SyntheticKind.NULL_DEVICE,
      fdflags: deviceAppendNonblock,
    })
    expect(tokenOf(lateNull)).toEqual({
      kind: SyntheticKind.NULL_DEVICE,
      fdflags: FDFLAG_NONBLOCK,
    })
    expect(tokenOf(hostsNonblock)).toMatchObject({
      kind: ResourceKind.SYNTHETIC_FILE,
      file: HOSTS,
      text: syntheticFileText(HOSTS, lanes.a.fs.machineId),
      fdflags: deviceAppendNonblock,
    })
    expect(tokenOf(hostsMutated)).toMatchObject({
      kind: ResourceKind.SYNTHETIC_FILE,
      file: HOSTS,
      fdflags: FDFLAG_NONBLOCK,
    })
    expect(tokenOf(lateHosts)).toMatchObject({
      kind: ResourceKind.SYNTHETIC_FILE,
      file: HOSTS,
      fdflags: FDFLAG_NONBLOCK,
    })

    // Matched and sibling-opened TTY tokens both share their live fdflags SharedArrayBuffer cell.
    const matchedToken = tokenOf(matchedPty.master)
    const lateToken = tokenOf(latePty.master)
    expect(isWorkerTtyDescriptorToken(matchedToken)).toBe(true)
    expect(isWorkerTtyDescriptorToken(lateToken)).toBe(true)
    if (!isWorkerTtyDescriptorToken(matchedToken) || !isWorkerTtyDescriptorToken(lateToken)) {
      throw new Error("expected TTY tokens")
    }
    expect(matchedToken.fdflags).toBe(matchedMasterEndpoint.fdflagsBuffer)
    expect(Atomics.load(new Int32Array(matchedToken.fdflags), 0)).toBe(FDFLAG_NONBLOCK)
    expect(lateToken.fdflags).toBe(lateMasterEndpoint.fdflagsBuffer)
    expect(Atomics.load(new Int32Array(lateToken.fdflags), 0)).toBe(FDFLAG_NONBLOCK)

    // Subsequent WASI fd_fdstat_set_flags from Lane B updates the shared TTY cell visible to child.
    expect(await lanes.b.run(RelayLaneOp.SET_FLAGS, latePty.master, { fdflags: 0 })).toBe(0)
    expect(Atomics.load(new Int32Array(lateToken.fdflags), 0)).toBe(0)
    expect(fdstatLane(lanes.a, latePty.master).fdflags).toBe(0)

    await kernel.retireStagedContext(baseRequest.childContextKey)
  })
}

test(
  "real WASI path_open and fd_fdstat_set_flags preserve live nonblocking flags across devices and sibling TTYs",
  () => withTtyLanes(exerciseLiveWasiDeviceAndTtyFlags),
  TEST_CAP_MS,
)

/**
 * Exercise `exportExactSpawnBindings` from a thread that reaches `/etc/hosts` and a TTY only by
 * relay (`isSnapshotEndpoint`):
 * - Private fork (`{ dropCloexec: false }` without `forkSnapshot`) still rejects `isSnapshotEndpoint`
 *   with `ENOTSUP` and never encodes `sourceSlot` on normal bindings.
 * - Authoritative fork (`{ dropCloexec: false, forkSnapshot: true }`) omits `isSnapshotEndpoint`
 *   descriptors at reserve time so the committed snapshot materializes them cleanly with their
 *   shared cursor and TTY flags cell.
 */
async function exerciseSnapshotEndpointReserveAndSourceSlotScope(lanes: TtyLanes) {
  for (const fd of [0, 1, 2]) expect(lanes.a.call("fd_close", fd)).toBe(0)
  // First verify private fork omits sourceSlot while authoritative fork includes it on normal fds.
  const privateExport = exportForkReserve(lanes.a, 90, { dropCloexec: false })
  const authoritativeExport = exportForkReserve(lanes.a, 91, FORK_SNAPSHOT)
  expect(privateExport.exported.bindings.length).toBeGreaterThan(0)
  for (const binding of privateExport.exported.bindings) {
    expect(binding.sourceSlot).toBeUndefined()
  }
  expect(authoritativeExport.exported.bindings.some((b) => b.sourceSlot !== undefined)).toBe(true)

  // Lane A opens a PTY and cursor-backed /etc/hosts (with FDFLAG_NONBLOCK).
  const pty = lanes.openPty()
  expect(lanes.a.call("fd_fdstat_set_flags", pty.master, FDFLAG_NONBLOCK)).toBe(0)
  const hosts = openWithFlags(lanes, `/etc/${HOSTS}`, HOSTS_RIGHTS, FDFLAG_NONBLOCK)

  // Attach an in-process sibling lane so it adopts both descriptors as `isSnapshotEndpoint`.
  const siblingConn = lanes.sharedFs.connectSibling(lanes.identity)
  const sibling = createKernelLane(
    {
      client: siblingConn,
      dispose() {},
    },
    relayLanePreview1(),
    { sibling: true },
  )
  try {
    installRelayedTerminals(sibling.wasi.descriptors, lanes.tty)
    ;(await sibling.fs.relayedSyntheticFiles())(sibling.wasi.descriptors)
    // Verify relayed fdstat on Worker Lane B first, then adopt both descriptors on `sibling`.
    expect(await lanes.b.run(RelayLaneOp.FDSTAT, pty.master)).toMatchObject({
      errno: 0,
      fdflags: FDFLAG_NONBLOCK,
    })
    expect(await lanes.b.run(RelayLaneOp.FDSTAT, hosts)).toMatchObject({
      errno: 0,
      fdflags: FDFLAG_NONBLOCK,
    })
    expect(sibling.wasi.descriptors.get(pty.master)).toBeDefined()
    expect(sibling.wasi.descriptors.get(hosts)).toBeDefined()

    // Private fork (without forkSnapshot) still refuses `isSnapshotEndpoint` with ENOTSUP.
    expect(() => exportForkReserve(sibling, 92, { dropCloexec: false })).toThrow(ProcessError)
    try {
      exportForkReserve(sibling, 92, { dropCloexec: false })
    } catch (error) {
      expect(error).toBeInstanceOf(ProcessError)
      expect((error as ProcessError).errno).toBe(ProcessErrno.NOTSUP)
    }

    // Authoritative fork omits `isSnapshotEndpoint` descriptors at reserve time without throwing.
    const reserve = exportForkReserve(sibling, 93, FORK_SNAPSHOT)
    expect(reserve.exported.bindings.some((b) => b.fd === pty.master)).toBe(false)
    expect(reserve.exported.bindings.some((b) => b.fd === hosts)).toBe(false)

    // Committed snapshot then materializes both the relayed PTY and cursor-backed /etc/hosts.
    const { image, root, ttys } = makeOwnerMirroringLanes(lanes)
    const seededMaster = seedMirroredTty(ttys, image, root.pid)
    const seededSlave = seedMirroredTty(ttys, image, root.pid)
    const ownerImage: OwnerImage = {
      ...image,
      root: {
        ...image.root,
        ttys: {
          ...ttys,
          retainTransfer(holder: number, endpointId: number) {
            const target =
              endpointId === pty.masterId ? seededMaster.endpointId : seededSlave.endpointId
            return ttys.retainTransfer(holder, target)
          },
        } as TtyController,
      },
    }
    const childUnit = reserveForkChild(ownerImage.root)
    await withForkLane(lanes.sharedFs, lanes.identity, async (kernel, baseRequest) => {
      Atomics.store(
        new Int32Array(ownerImage.root.vfsAllocator),
        IdentityCounter.NEXT_CONTEXT,
        baseRequest.childContextKey,
      )
      const prepared = prepareSpawnResources(
        ownerImage,
        childUnit.pid,
        directoryState(root).job,
        JobLifetime.INDEPENDENT,
        "process",
        "/",
        undefined,
        reserve.request,
        { deferValidation: true },
      )
      const stage: PreparedStage = {}
      await runStagePhase(
        ownerImage,
        prepared,
        undefined,
        true,
        snapshotHost(kernel),
        stage,
        FORK_SNAPSHOT,
      )
      const { bindings, resources } = materializeStagedBindings(ownerImage, prepared, stage)
      const resolvedCells = await resolveStagedCellsMap(lanes, resources as CommittedResource[])
      const joined = joinSpawnResources(
        resources as CommittedResource[],
        reserve.attachment,
        () => {
          throw new Error("unexpected pipe bind")
        },
        bindings,
        (ref) => resolvedCells.get(`${ref.installer}:${ref.id}`),
      )
      const tokenOf = (fd: number) => {
        const binding = bindings.find((entry) => entry.fd === fd)
        expect(binding).toBeDefined()
        return joined[binding!.reference] as Record<string, unknown>
      }
      const masterEndpoint = lanes.a.wasi.descriptors.get(pty.master)!.resource as TtyEndpoint
      const masterToken = tokenOf(pty.master)
      expect(isWorkerTtyDescriptorToken(masterToken)).toBe(true)
      if (!isWorkerTtyDescriptorToken(masterToken)) throw new Error("expected master TTY token")
      expect(masterToken.fdflags).toBe(masterEndpoint.fdflagsBuffer)
      expect(Atomics.load(new Int32Array(masterToken.fdflags), 0)).toBe(FDFLAG_NONBLOCK)
      expect(tokenOf(hosts)).toMatchObject({
        kind: ResourceKind.SYNTHETIC_FILE,
        file: HOSTS,
        fdflags: FDFLAG_NONBLOCK,
      })
      await kernel.retireStagedContext(baseRequest.childContextKey)
    })
  } finally {
    sibling.dispose()
  }
}

test(
  "authoritative fork omits snapshot endpoints at reserve while private fork keeps sourceSlot off and rejects them",
  () => withTtyLanes(exerciseSnapshotEndpointReserveAndSourceSlotScope),
  TEST_CAP_MS,
)

/**
 * Relayed PTY reads must select blocking vs nonblocking from the same live flags cell as `fdstat`,
 * including after `dup` in the relayed thread and after the owning sibling clears `O_NONBLOCK`.
 */
async function exerciseRelayedTtyLiveNonblockIo(lanes: TtyLanes) {
  const pty = lanes.openPty()
  // Sibling A sets NONBLOCK on the PTY master: Lane B's empty read must return EAGAIN immediately.
  expect(lanes.a.call("fd_fdstat_set_flags", pty.master, FDFLAG_NONBLOCK)).toBe(0)
  expect(await lanes.b.run<ReadResult>(RelayLaneOp.READ, pty.master, { count: 8 })).toMatchObject({
    errno: EAGAIN,
  })
  // Dup inside Lane B keeps live NONBLOCK rather than reverting to a zeroed local cell.
  const duped = await lanes.b.run<{ fd: number }>(RelayLaneOp.DUP, pty.master)
  expect(await lanes.b.run<ReadResult>(RelayLaneOp.READ, duped.fd, { count: 8 })).toMatchObject({
    errno: EAGAIN,
  })
  // Lane B mutating flags and then Lane A clearing NONBLOCK must restore blocking on `duped.fd`.
  expect(await lanes.b.run(RelayLaneOp.SET_FLAGS, duped.fd, { fdflags: FDFLAG_NONBLOCK })).toBe(0)
  expect(lanes.a.call("fd_fdstat_set_flags", pty.master, 0)).toBe(0)
  expect(await lanes.b.run(RelayLaneOp.FDSTAT, duped.fd)).toMatchObject({ errno: 0, fdflags: 0 })

  const blocked = await lanes.b.post<ReadResult>(RelayLaneOp.READ, duped.fd, { count: 8 })
  let settledEarly = false
  void blocked.reply.then(() => {
    settledEarly = true
  })
  // Yield briefly: the empty read must remain blocked (never return EAGAIN).
  await new Promise((resolve) => setTimeout(resolve, 25))
  expect(settledEarly).toBe(false)
  expect(writeText(lanes.a, pty.slave, "hi")).toBe(0)
  expect(await blocked.reply).toMatchObject({ errno: 0, text: "hi" })

  // Lane B setting NONBLOCK again makes empty reads return EAGAIN on both aliases and updates A.
  expect(await lanes.b.run(RelayLaneOp.SET_FLAGS, duped.fd, { fdflags: FDFLAG_NONBLOCK })).toBe(0)
  expect(fdstatLane(lanes.a, pty.master)).toMatchObject({ errno: 0, fdflags: FDFLAG_NONBLOCK })
  expect(await lanes.b.run<ReadResult>(RelayLaneOp.READ, pty.master, { count: 8 })).toMatchObject({
    errno: EAGAIN,
  })
  expect(await lanes.b.run(RelayLaneOp.CLOSE, duped.fd)).toMatchObject({ errno: 0 })
  expect(lanes.a.call("fd_close", pty.master)).toBe(0)
  expect(lanes.a.call("fd_close", pty.slave)).toBe(0)
  await lanes.owner.settled()
  expect(lanes.terminals.readSlot(pty.slot).live).toBe(false)
}

test(
  "relayed PTY reads follow live O_NONBLOCK across sibling set/clear and dup",
  () => withTtyLanes(exerciseRelayedTtyLiveNonblockIo),
  TEST_CAP_MS,
)

/**
 * When the opener's `CellKind.TTY_FLAGS` post is lost, fork staging must fail with EIO and roll
 * back all inherited pipe holds and terminal pins rather than silently falling back to a fresh
 * zeroed cell. Joining an advertised but unresolved TTY flags cell must also throw ENOTSUP.
 */
async function exerciseLostTtyFlagsNoticeRollback(lanes: TtyLanes) {
  const { read: pipeRead, write: pipeWrite, controller } = lanes.pipe()
  // Hold and lose the TTY flags cell post while keeping the pipe notice delivered.
  const held = lanes.holdNotices()
  const pty = lanes.openPty()
  expect(lanes.a.call("fd_fdstat_set_flags", pty.master, FDFLAG_APPEND | FDFLAG_NONBLOCK)).toBe(0)
  held.lose()
  try {
    await withForkLane(lanes.sharedFs, lanes.identity, async (kernel, baseRequest) => {
      let caught: unknown
      try {
        await kernel.stageContext({ ...baseRequest, forkSnapshot: true })
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(ProcessError)
      expect((caught as ProcessError).errno).toBe(EIO)
      await kernel.retireStagedContext(baseRequest.childContextKey)
    })
    // Rollback unpinned the TTY hold and released every inherited pipe hold cleanly.
    expect(lanes.a.call("fd_close", pty.master)).toBe(0)
    await lanes.owner.settled()
    expect(lanes.terminals.readSlot(pty.slot).slave.hangup).toBe(true)
    expect(lanes.a.call("fd_close", pty.slave)).toBe(0)
    await lanes.owner.settled()
    expect(lanes.terminals.readSlot(pty.slot).live).toBe(false)
    expect(lanes.owner.faults).toEqual([])
  } finally {
    lanes.a.call("fd_close", pipeRead)
    lanes.a.call("fd_close", pipeWrite)
    controller.dispose()
  }
}

test(
  "lost TTY flags cell notice fails fork staging and rolls back all holds",
  () => withTtyLanes(exerciseLostTtyFlagsNoticeRollback),
  TEST_CAP_MS,
)

test("joining a staged TTY rejects an advertised unresolved flags cell and only allocates when absent", () => {
  const advertised: CommittedResource[] = [
    {
      kind: ResourceKind.TTY_STAGED,
      transferId: 1,
      slot: 0,
      generation: 1,
      endpointId: 10,
      role: TtyRole.MASTER,
      fdflags: FDFLAG_NONBLOCK,
      flags: { id: "lost-tty-cell", installer: 1 },
    },
  ]
  expect(() =>
    joinSpawnResources(
      advertised,
      undefined,
      () => {
        throw new Error("unexpected pipe bind")
      },
      undefined,
      () => undefined,
    ),
  ).toThrow(ProcessError)

  const unadvertised: CommittedResource[] = [
    {
      kind: ResourceKind.TTY_STAGED,
      transferId: 2,
      slot: 0,
      generation: 1,
      endpointId: 11,
      role: TtyRole.MASTER,
      fdflags: FDFLAG_APPEND | FDFLAG_NONBLOCK,
    },
  ]
  const tokens = joinSpawnResources(unadvertised, undefined, () => {
    throw new Error("unexpected pipe bind")
  })
  const token = tokens[0]
  expect(isWorkerTtyDescriptorToken(token)).toBe(true)
  if (!isWorkerTtyDescriptorToken(token)) throw new Error("expected TTY token")
  expect(Atomics.load(new Int32Array(token.fdflags), 0)).toBe(FDFLAG_APPEND | FDFLAG_NONBLOCK)
})
