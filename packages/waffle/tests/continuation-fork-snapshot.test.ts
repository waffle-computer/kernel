import { afterEach, expect, test } from "bun:test"
import { createRuntimeTerminalCodec } from "../browser/runtime-terminals.js"
import { RUNTIME_FD_BASE } from "../core/fd-numbering.js"
import { EAGAIN, ENOTCAPABLE, SUCCESS } from "../core/control/errno.js"
import { FDFLAG_APPEND, FDFLAG_NONBLOCK } from "../core/fd-flags.js"
import { DIRECTORY_OFD_BYTES, resourceOfdId, shareDirectoryOfd } from "../core/open-file.js"
import { NodeKinds } from "../core/node-kinds.js"
import {
  RIGHT_FD_FDSTAT_SET_FLAGS,
  RIGHT_FD_READ,
  RIGHT_FD_WRITE,
  RIGHT_PATH_OPEN,
} from "../core/rights.js"
import {
  DeviceEndpoint,
  HostStreamUnit,
  PipeDirection,
  SlotKind,
  deviceEndpointId,
} from "../core/slot-kind.js"
import { SyntheticFile, syntheticFileCode } from "../core/synthetic-files.js"
import { directoryState } from "../proc/directory.js"
import { createFilesystemDescriptorCodec } from "../proc/filesystem-codec.js"
import {
  type CommittedResource,
  type SpawnAttachment,
  joinSpawnResources,
  splitSpawnResources,
} from "../proc/owner/attachment.js"
import { exportExactSpawnBindings } from "../proc/owner/exact-bindings.js"
import { finalizeForkSnapshot } from "../proc/owner/exact-stage.js"
import { reserveForkChild } from "../proc/owner/fork.js"
import type { LaneKernel } from "../proc/owner/kernel-lane.js"
import {
  OwnerRequestKind,
  decodeOwnerRequestFrame,
  encodeOwnerRequest,
} from "../proc/owner/request-codec.js"
import { ResourceKind } from "../proc/owner/resource-kind.js"
import {
  ContextRelease,
  checkedRequest,
  materializeStagedBindings,
  prepareSpawnResources,
  releasePreparedResources,
  runStagePhase,
  type OwnerImage,
  type PreparedStage,
} from "../proc/owner/spawn.js"
import { TtyController } from "../proc/tty/controller.js"
import { TtyRole } from "../proc/tty/table.js"
import { PipeController } from "../proc/pipes.js"
import { JobLifetime, ProcessErrno, ProcessError } from "../proc/types.js"
import { createWorkerPipeCodec } from "../proc/worker-pipes.js"
import { Errno } from "../vfs/errno.js"
import { FD_FLAG_CLOEXEC } from "../vfs/fcntl-fd-flags.js"
import { STATUS_FLAG_APPEND, STATUS_FLAG_NONBLOCK } from "../vfs/kernel/index.js"
import type { DescriptorBorrow } from "../vfs/kernel/ofd.js"
import { StageForkResourceKind } from "../vfs/kernel/process-table.js"
import { requestedImage } from "../vfs/kernel/image-record.js"
import { FcntlFdCmd, IdentityCounter } from "../vfs/transport/lane-layout.js"
import { KernelRequestType } from "../vfs/worker/protocol.js"
import { SocketTransfers } from "../vfs/worker/socket-transfers.js"
import { closed, written } from "./fixtures/endpoint-export-harness.js"
import { FORK_TASK, withForkLane } from "./fixtures/continuation-stage.js"
import {
  TEST_CAP_MS,
  eventually,
  tryReadA,
  withRelayLanes,
  type RelayLanes,
} from "./fixtures/relay-lanes.js"
import { makeS2a2OwnerEnv } from "./fixtures/s2a2-harness.js"
import { createKernelEnv, type KernelEnv } from "./helpers/authority-kernel-env.js"
import { createTestVfsIdentity } from "./vfs-test-fs.js"

const PARENT = 50
const CHILD = 51
const SECOND_CHILD = 52
const PARENT_PID = 21
const FORK_SNAPSHOT = { dropCloexec: false, forkSnapshot: true } as const
const CREATE_RW = { access: "readwrite", create: true } as const
const ROOT_CALLER = { contextKey: PARENT, uid: 105, gid: 205, groups: [305], umask: 0o027 }

const envs: KernelEnv[] = []

afterEach(async () => {
  for (const env of envs.splice(0)) await env.dispose()
})

async function createSnapshotEnv(clockStart = 1000) {
  let now = clockStart
  const env = await createKernelEnv({ clock: { bootEpochMs: 0, sinceBoot: () => now } })
  envs.push(env)
  const table = env.processTable
  const source = table.createProcess({
    contextKey: PARENT,
    caller: ROOT_CALLER,
    task: { taskPid: PARENT_PID },
    image: requestedImage("/bin/git", ["git", "fetch"]),
  })
  const parent = env.attachGuest(source.caller).client
  const { kernel } = await env.attachAuthority()
  return {
    env,
    table,
    source,
    parent,
    kernel,
    advanceClock(ms: number) {
      now += ms
    },
  }
}

function makeOwnerWithUniqueTtys(contextKey: number): {
  readonly image: OwnerImage
  readonly root: ReturnType<typeof makeS2a2OwnerEnv>["root"]
  readonly ttys: TtyController
  readonly ttyCaller: {
    readonly imageKey: number
    readonly holder: number
    readonly pid: number
    readonly logicalPid: number
    readonly pgid: number
    readonly sid: number
    readonly uid: number
    readonly gid: number
  }
} {
  let nextTransferId = 1
  const env = makeS2a2OwnerEnv({ contextKey })
  const ttys = new TtyController(env.image.root.ttyTable, {
    signalGroup() {},
    signalSessionLeader() {},
    hasLiveGroupInSession: () => false,
    isSigttouIgnoredOrBlocked: () => false,
    allocateTransferId: () => nextTransferId++,
    resolveCaller: () => undefined,
  })
  const image: OwnerImage = {
    ...env.image,
    root: { ...env.image.root, ttys },
  }
  const ttyCaller = {
    imageKey: image.key,
    holder: image.holder,
    pid: env.root.pid,
    logicalPid: env.root.pid,
    pgid: env.root.pid,
    sid: env.root.pid,
    uid: 0,
    gid: 0,
  }
  return { image, root: env.root, ttys, ttyCaller }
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

function exportReserveRequest(lanes: RelayLanes, pid: number) {
  const descriptors = lanes.a.wasi.descriptors
  const codec = createRuntimeTerminalCodec({
    descriptors,
    fallback: createWorkerPipeCodec({ fallback: createFilesystemDescriptorCodec(lanes.a.fs) }),
  })
  const exported = exportExactSpawnBindings(descriptors, undefined, codec, pid, FORK_SNAPSHOT)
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
  return { request, attachment }
}

test("empty descriptor table retains renamed cwd, root, credentials, and fresh start time", async () => {
  const { table, source, parent, kernel, advanceClock } = await createSnapshotEnv(500)
  await parent.mkdir("/workspace")
  await parent.chdir("/workspace")
  await parent.rename("/workspace", "/moved")
  const opened = await parent.open("/moved/temp", CREATE_RW)
  const reserveBindings = [
    {
      fd: opened,
      reference: 0,
      rightsBase: RIGHT_FD_READ | RIGHT_FD_WRITE,
      rightsInheriting: 0n,
      sourceSlot: { fd: opened, incarnation: source.fds.require(opened).slotIncarnation },
    },
  ]
  const reserveResources: CommittedResource[] = [
    { kind: ResourceKind.VFS, resource: NodeKinds.FILE, kernelFd: opened },
  ]
  // Sibling closes the last descriptor before the fenced cut, leaving an empty table.
  await parent.closeFd(opened)
  expect(parent.listSlots()).toEqual([])
  advanceClock(250)

  const staged = await kernel.stageContext({
    parentContextKey: PARENT,
    childContextKey: CHILD,
    task: FORK_TASK,
    ...FORK_SNAPSHOT,
  })
  expect(staged.forkSlots).toEqual([])
  expect(staged.stagedCwd).toBe("/moved")
  const child = table.requireProcess(CHILD)
  expect(child.started).toBe(750)
  expect(child.started).toBeGreaterThan(source.started)
  expect(child.caller).toEqual({ ...ROOT_CALLER, contextKey: CHILD })
  expect(child.caller.groups).not.toBe(source.caller.groups)

  // Parent moving away and renaming cwd does not lose the child's retained cwdRef.
  await parent.chdir("/")
  await parent.rename("/moved", "/final-cwd")
  expect(await table.reconstructCwd(CHILD)).toBe("/final-cwd")

  const { image, root } = makeOwnerWithUniqueTtys(PARENT)
  const childUnit = reserveForkChild(image.root)
  Atomics.store(new Int32Array(image.root.vfsAllocator), IdentityCounter.NEXT_CONTEXT, CHILD)
  const prepared = prepareSpawnResources(
    image,
    childUnit.pid,
    directoryState(root).job,
    JobLifetime.INDEPENDENT,
    "process",
    "/",
    undefined,
    checkedRequest({
      executable: "/bin/git",
      argv: ["git"],
      env: {},
      cwd: "/",
      fds: [],
      job: 1,
      exactDescriptors: true,
      bindings: reserveBindings,
      resources: reserveResources,
      launchData: false,
    }),
    { deferValidation: true },
  )
  const { bindings, resources } = materializeStagedBindings(image, prepared, {
    staged,
    forkSnapshot: true,
  })
  expect(bindings).toEqual([])
  expect(resources).toEqual([{ kind: ResourceKind.DROPPED }])
  const attachment: SpawnAttachment = { entries: [{ kind: ResourceKind.VFS, fdflags: 0 }] }
  const joined = joinSpawnResources(
    resources as CommittedResource[],
    attachment,
    () => {
      throw new Error("unexpected pipe bind")
    },
    bindings,
  )
  expect(joined).toEqual([])
  await kernel.retireStagedContext(CHILD)
})

test("sibling open, close, fd reuse, dup2, CLOEXEC, and status flags before cut succeed in one turn", async () => {
  const { table, source, parent, kernel } = await createSnapshotEnv()
  const baseFd = await parent.open("/alpha", CREATE_RW)
  const reusedFd = await parent.open("/old-file", CREATE_RW)
  const closedFd = await parent.open("/gone", CREATE_RW)
  const oldReusedInc = source.fds.require(reusedFd).slotIncarnation
  const baseInc = source.fds.require(baseFd).slotIncarnation

  // Reserve-time view sees baseFd, reusedFd (old incarnation), and closedFd.
  const reserveReq = checkedRequest({
    executable: "/bin/git",
    argv: ["git"],
    env: {},
    cwd: "/",
    fds: [],
    job: 1,
    exactDescriptors: true,
    bindings: [
      {
        fd: baseFd,
        reference: 0,
        rightsBase: RIGHT_FD_READ | RIGHT_FD_WRITE,
        rightsInheriting: 0n,
        sourceSlot: { fd: baseFd, incarnation: baseInc },
      },
      {
        fd: reusedFd,
        reference: 1,
        rightsBase: RIGHT_FD_READ | RIGHT_FD_WRITE,
        rightsInheriting: 0n,
        sourceSlot: { fd: reusedFd, incarnation: oldReusedInc },
      },
      {
        fd: closedFd,
        reference: 2,
        rightsBase: RIGHT_FD_READ | RIGHT_FD_WRITE,
        rightsInheriting: 0n,
        sourceSlot: { fd: closedFd, incarnation: source.fds.require(closedFd).slotIncarnation },
      },
    ],
    resources: [
      {
        kind: ResourceKind.VFS,
        resource: NodeKinds.FILE,
        kernelFd: baseFd,
        slotIncarnation: baseInc,
      },
      {
        kind: ResourceKind.VFS,
        resource: NodeKinds.FILE,
        kernelFd: reusedFd,
        slotIncarnation: oldReusedInc,
      },
      { kind: ResourceKind.VFS, resource: NodeKinds.FILE, kernelFd: closedFd },
    ],
    launchData: false,
  })

  // Sibling mutates descriptors between reserve and the fenced fork cut:
  await parent.closeFd(closedFd)
  await parent.closeFd(reusedFd)
  const replacedFd = await parent.open("/replacement", CREATE_RW)
  expect(replacedFd).toBe(reusedFd)
  expect(source.fds.require(replacedFd).slotIncarnation).not.toBe(oldReusedInc)
  const siblingOpenedFd = await parent.open("/sibling-opened", { ...CREATE_RW, cloexec: true })
  const dupTarget = 9
  await parent.dup2(baseFd, dupTarget)
  await parent.fcntlFd(baseFd, FcntlFdCmd.F_SETFD, BigInt(FD_FLAG_CLOEXEC))
  source.fds.setStatusFlags(baseFd, STATUS_FLAG_NONBLOCK | STATUS_FLAG_APPEND)

  // One authoritative STAGE_CONTEXT turn — zero retries even though reserve-time slots changed.
  const { image, root } = makeOwnerWithUniqueTtys(PARENT)
  const childUnit = reserveForkChild(image.root)
  Atomics.store(new Int32Array(image.root.vfsAllocator), IdentityCounter.NEXT_CONTEXT, CHILD)
  const prepared = prepareSpawnResources(
    image,
    childUnit.pid,
    directoryState(root).job,
    JobLifetime.INDEPENDENT,
    "process",
    "/",
    undefined,
    reserveReq,
    { deferValidation: true },
  )
  const stage: PreparedStage = {}
  await runStagePhase(image, prepared, undefined, true, snapshotHost(kernel), stage, FORK_SNAPSHOT)
  const slots = stage.staged!.forkSlots!
  expect(slots.map((slot) => slot.fd)).toEqual([baseFd, replacedFd, siblingOpenedFd, dupTarget])
  const slotByFd = new Map(slots.map((slot) => [slot.fd, slot]))
  expect(slotByFd.get(baseFd)!.cloexec).toBe(true)
  expect(slotByFd.get(baseFd)!.fdflags).toBe(FDFLAG_NONBLOCK | FDFLAG_APPEND)
  expect(slotByFd.get(dupTarget)!.cloexec).toBe(false)
  expect(slotByFd.get(dupTarget)!.description).toBe(slotByFd.get(baseFd)!.description)
  expect(slotByFd.get(dupTarget)!.fdflags).toBe(FDFLAG_NONBLOCK | FDFLAG_APPEND)
  expect(slotByFd.get(siblingOpenedFd)!.cloexec).toBe(true)
  expect(slotByFd.get(replacedFd)!.slotIncarnation).not.toBe(oldReusedInc)

  const { bindings, resources } = materializeStagedBindings(image, prepared, stage)
  // All 3 stale reserve-time file entries are DROPPED; 4 fresh VFS_STAGED entries carry live fdflags.
  expect(resources.slice(0, 3)).toEqual([
    { kind: ResourceKind.DROPPED },
    { kind: ResourceKind.DROPPED },
    { kind: ResourceKind.DROPPED },
  ])
  const attachment: SpawnAttachment = {
    entries: [
      { kind: ResourceKind.VFS, fdflags: 0 },
      { kind: ResourceKind.VFS, fdflags: 0 },
      { kind: ResourceKind.VFS, fdflags: 0 },
    ],
  }
  const joined = joinSpawnResources(
    resources as CommittedResource[],
    attachment,
    () => {
      throw new Error("unexpected pipe bind")
    },
    bindings,
  ) as { kind: string; resource: string; kernelFd: number; fdflags?: number }[]
  expect(bindings.map((b) => b.fd)).toEqual([baseFd, replacedFd, siblingOpenedFd, dupTarget])
  const baseBinding = bindings.find((b) => b.fd === baseFd)!
  expect(baseBinding.cloexec).toBe(true)
  expect(joined[baseBinding.reference]!.fdflags).toBe(FDFLAG_NONBLOCK | FDFLAG_APPEND)
  expect(table.requireProcess(CHILD).fds.require(dupTarget).ofd).toBe(
    source.fds.require(baseFd).ofd,
  )
  await kernel.retireStagedContext(CHILD)
})

async function runDemuxBeforeCut(
  lanes: RelayLanes,
  owner: ReturnType<typeof makeOwnerWithUniqueTtys>,
) {
  const { a, sharedFs, identity, pipe } = lanes
  const { image, root } = owner
  const beforePipe = pipe()
  const reserveA = exportReserveRequest(lanes, 1)
  expect(a.call("fd_close", beforePipe.write)).toBe(SUCCESS)
  await eventually(() => tryReadA(a, beforePipe.read), 0)

  await withForkLane(sharedFs, identity, async (kernel, req) => {
    const childUnit = reserveForkChild(image.root)
    Atomics.store(
      new Int32Array(image.root.vfsAllocator),
      IdentityCounter.NEXT_CONTEXT,
      req.childContextKey,
    )
    const prepared = prepareSpawnResources(
      image,
      childUnit.pid,
      directoryState(root).job,
      JobLifetime.INDEPENDENT,
      "process",
      "/",
      undefined,
      reserveA.request,
      { deferValidation: true },
    )
    const stage: PreparedStage = {}
    await runStagePhase(
      image,
      prepared,
      undefined,
      true,
      snapshotHost(kernel),
      stage,
      FORK_SNAPSHOT,
    )
    const fds = stage.staged!.forkSlots!.map((slot) => slot.fd)
    expect(fds).not.toContain(beforePipe.write)
    expect(fds).toContain(beforePipe.read)
    const { bindings, resources } = materializeStagedBindings(image, prepared, stage)
    expect(bindings.map((b) => b.fd)).not.toContain(beforePipe.write)
    joinSpawnResources(
      resources as CommittedResource[],
      reserveA.attachment,
      () => {
        throw new Error("kernel already owns pipe")
      },
      bindings,
    )
    await kernel.retireStagedContext(req.childContextKey)
  })
}

async function runDemuxAfterCut(
  lanes: RelayLanes,
  owner: ReturnType<typeof makeOwnerWithUniqueTtys>,
) {
  const { a, sharedFs, identity, pipe, startLane } = lanes
  const { image, root } = owner
  const afterPipe = pipe()
  const reserveB = exportReserveRequest(lanes, 1)

  await withForkLane(sharedFs, identity, async (kernel, req) => {
    const childUnit = reserveForkChild(image.root)
    Atomics.store(
      new Int32Array(image.root.vfsAllocator),
      IdentityCounter.NEXT_CONTEXT,
      req.childContextKey,
    )
    const prepared = prepareSpawnResources(
      image,
      childUnit.pid,
      directoryState(root).job,
      JobLifetime.INDEPENDENT,
      "process",
      "/",
      undefined,
      reserveB.request,
      { deferValidation: true },
    )
    const stage: PreparedStage = {}
    await runStagePhase(
      image,
      prepared,
      undefined,
      true,
      snapshotHost(kernel),
      stage,
      FORK_SNAPSHOT,
    )
    expect(stage.staged!.forkSlots!.map((slot) => slot.fd)).toContain(afterPipe.write)
    expect(a.call("fd_close", afterPipe.write)).toBe(SUCCESS)
    expect(tryReadA(a, afterPipe.read)).toBe(-EAGAIN)

    const attached = await sharedFs.attachSpawned(identity, {
      contextKey: req.childContextKey,
      parentContextKey: identity.contextKey,
      parentCaller: identity.caller,
      task: { taskPid: childUnit.pid },
      cloned: true,
    })
    attached.publish()
    const childLane = await startLane(sharedFs.connect(attached.identity))
    expect(await written(childLane, afterPipe.write, "after-cut")).toEqual({
      errno: SUCCESS,
      written: 9,
    })
    await eventually(() => tryReadA(a, afterPipe.read), "after-cut")
    expect(await closed(childLane, afterPipe.write)).toEqual({ errno: SUCCESS })
    await eventually(() => tryReadA(a, afterPipe.read), 0)
  })
}

async function verifyDemuxOrderings(lanes: RelayLanes) {
  const owner = makeOwnerWithUniqueTtys(lanes.identity.contextKey)
  await runDemuxBeforeCut(lanes, owner)
  await runDemuxAfterCut(lanes, owner)
}

test(
  "demux EOF pipe close before vs after the cut both succeed without retry",
  () => withRelayLanes(verifyDemuxOrderings),
  TEST_CAP_MS,
)

test("matches surviving host attachments by incarnation and description while discarding stale exports", async () => {
  const { source, parent, kernel } = await createSnapshotEnv()
  const { image, root, ttys, ttyCaller } = makeOwnerWithUniqueTtys(PARENT)

  // Install descriptors in parent kernel table:
  // 1) Surviving opaque host attachment at fd 7, later dup'd to fd 14.
  const opaqueFd = source.fds.installEndpoint(
    {
      kind: SlotKind.DEVICE,
      endpointId: deviceEndpointId(DeviceEndpoint.HOST_STREAM, HostStreamUnit.OPAQUE),
      secondary: false,
      cloexec: false,
      grant: { base: RIGHT_FD_WRITE, inheriting: 0n },
    },
    7,
  )
  const opaqueInc = source.fds.require(opaqueFd).slotIncarnation

  // 2) Stale opaque host attachment at fd 8, later closed and reused by a regular file.
  const staleFd = source.fds.installEndpoint(
    {
      kind: SlotKind.DEVICE,
      endpointId: deviceEndpointId(DeviceEndpoint.HOST_STREAM, HostStreamUnit.OPAQUE),
      secondary: false,
      cloexec: false,
      grant: { base: RIGHT_FD_WRITE, inheriting: 0n },
    },
    8,
  )
  const staleInc = source.fds.require(staleFd).slotIncarnation

  // 3) Surviving directory at fd 9 with a shared directory cursor SAB, later dup'd to fd 15.
  await parent.mkdir("/dir")
  const rawDirFd = await parent.open("/dir", { access: "read", directory: true })
  await parent.dup2(rawDirFd, 9)
  await parent.closeFd(rawDirFd)
  const dirFd = 9
  const dirInc = source.fds.require(dirFd).slotIncarnation
  source.fds.narrowGrant(dirFd, RIGHT_PATH_OPEN, RIGHT_FD_READ, { preopen: "/dir" })

  // 4) Surviving TTY at fd 10 (matched by incarnation) + sibling-opened TTY at fd 11 (synthesized).
  const ttyA = ttys.openPtmx(ttyCaller, 0)
  const ttyB = ttys.openPtmx(ttyCaller, 0)
  const ttyAFd = source.fds.installEndpoint(
    {
      kind: SlotKind.TTY,
      endpointId: ttyA.endpointId,
      secondary: false,
      cloexec: false,
      grant: { base: RIGHT_FD_READ | RIGHT_FD_WRITE, inheriting: 0n },
    },
    10,
  )
  const ttyAInc = source.fds.require(ttyAFd).slotIncarnation

  // 5) Surviving /etc/hosts at fd 12 (matched by incarnation) + sibling-opened /etc/hosts with cursor at fd 13.
  const hostsCode = syntheticFileCode(SyntheticFile.HOSTS)
  const synthAFd = source.fds.installEndpoint(
    {
      kind: SlotKind.DEVICE,
      endpointId: deviceEndpointId(DeviceEndpoint.SYNTHETIC_FILE, hostsCode),
      secondary: false,
      cloexec: false,
      grant: { base: RIGHT_FD_READ | RIGHT_FD_FDSTAT_SET_FLAGS, inheriting: 0n },
    },
    12,
  )
  const synthAInc = source.fds.require(synthAFd).slotIncarnation

  const survivingHostToken = { customHostSink: "alive" }
  const staleHostToken = { customHostSink: "stale" }
  const identity = createTestVfsIdentity()
  const directory = { kind: NodeKinds.DIRECTORY, handle: dirFd }
  const dirCursorSab = shareDirectoryOfd(directory, identity)
  const ttyAFdflagsSab = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
  const synthAOffsetSab = new SharedArrayBuffer(BigInt64Array.BYTES_PER_ELEMENT)
  const siblingSynthOffsetSab = new SharedArrayBuffer(BigInt64Array.BYTES_PER_ELEMENT)
  Atomics.store(new BigInt64Array(siblingSynthOffsetSab), 0, 17n)

  const reserveReq = checkedRequest({
    executable: "/bin/sh",
    argv: ["sh"],
    env: {},
    cwd: "/",
    fds: [],
    job: 1,
    exactDescriptors: true,
    bindings: [
      {
        fd: opaqueFd,
        reference: 0,
        rightsBase: RIGHT_FD_WRITE,
        rightsInheriting: 0n,
        sourceSlot: { fd: opaqueFd, incarnation: opaqueInc },
      },
      {
        fd: staleFd,
        reference: 1,
        rightsBase: RIGHT_FD_WRITE,
        rightsInheriting: 0n,
        sourceSlot: { fd: staleFd, incarnation: staleInc },
      },
      {
        fd: dirFd,
        reference: 2,
        rightsBase: RIGHT_PATH_OPEN,
        rightsInheriting: RIGHT_FD_READ,
        preopen: "/dir",
        sourceSlot: { fd: dirFd, incarnation: dirInc },
      },
      {
        fd: ttyAFd,
        reference: 3,
        rightsBase: RIGHT_FD_READ | RIGHT_FD_WRITE,
        rightsInheriting: 0n,
        sourceSlot: { fd: ttyAFd, incarnation: ttyAInc },
      },
      {
        fd: synthAFd,
        reference: 4,
        rightsBase: RIGHT_FD_READ,
        rightsInheriting: 0n,
        sourceSlot: { fd: synthAFd, incarnation: synthAInc },
      },
    ],
    resources: [
      { kind: ResourceKind.PLAIN_ATTACHED },
      { kind: ResourceKind.PLAIN_ATTACHED },
      {
        kind: ResourceKind.VFS,
        resource: NodeKinds.DIRECTORY,
        kernelFd: dirFd,
        slotIncarnation: dirInc,
      },
      {
        kind: ResourceKind.TTY,
        slot: ttyA.slot,
        generation: ttyA.generation,
        endpointId: ttyA.endpointId,
        role: TtyRole.MASTER,
      },
      { kind: ResourceKind.SYNTHETIC_FILE, file: SyntheticFile.HOSTS, fdflags: 0 },
    ],
    launchData: false,
  })
  const attachment: SpawnAttachment = {
    entries: [
      { kind: ResourceKind.PLAIN, token: survivingHostToken },
      { kind: ResourceKind.PLAIN, token: staleHostToken },
      { kind: ResourceKind.VFS, ofd: dirCursorSab },
      { kind: ResourceKind.TTY, fdflags: ttyAFdflagsSab },
      { kind: ResourceKind.SYNTHETIC_FILE, offset: synthAOffsetSab },
    ],
  }

  // Sibling mutations between reserve and cut:
  await parent.dup2(opaqueFd, 14)
  await parent.closeFd(staleFd)
  const replacement = await parent.open("/replaced-at-8", CREATE_RW)
  await parent.dup2(replacement, staleFd)
  await parent.closeFd(replacement)
  await parent.dup2(dirFd, 15)
  source.fds.setStatusFlags(synthAFd, STATUS_FLAG_NONBLOCK)
  const ttyBFd = source.fds.installEndpoint(
    {
      kind: SlotKind.TTY,
      endpointId: ttyB.endpointId,
      secondary: false,
      cloexec: true,
      grant: {
        base: RIGHT_FD_READ | RIGHT_FD_WRITE | RIGHT_FD_FDSTAT_SET_FLAGS,
        inheriting: 0n,
      },
    },
    11,
  )
  source.fds.setStatusFlags(ttyBFd, STATUS_FLAG_NONBLOCK)
  const synthBFd = source.fds.installEndpoint(
    {
      kind: SlotKind.DEVICE,
      endpointId: deviceEndpointId(DeviceEndpoint.SYNTHETIC_FILE, hostsCode),
      secondary: false,
      cloexec: false,
      grant: { base: RIGHT_FD_READ, inheriting: 0n },
      cursor: { id: "cursor-hosts-b", installer: PARENT },
    },
    13,
  )
  const termFd = source.fds.installEndpoint(
    {
      kind: SlotKind.DEVICE,
      endpointId: deviceEndpointId(DeviceEndpoint.HOST_STREAM, HostStreamUnit.TERMINAL_STDOUT),
      secondary: false,
      cloexec: false,
      grant: { base: RIGHT_FD_WRITE, inheriting: 0n },
    },
    16,
  )

  const childUnit = reserveForkChild(image.root)
  Atomics.store(new Int32Array(image.root.vfsAllocator), IdentityCounter.NEXT_CONTEXT, CHILD)
  const prepared = prepareSpawnResources(
    image,
    childUnit.pid,
    directoryState(root).job,
    JobLifetime.INDEPENDENT,
    "process",
    "/",
    undefined,
    reserveReq,
    { deferValidation: true },
  )
  const stage: PreparedStage = {}
  await runStagePhase(image, prepared, undefined, true, snapshotHost(kernel), stage, FORK_SNAPSHOT)
  const { bindings, resources } = materializeStagedBindings(image, prepared, stage)
  // Stale fd 8's reserve-time entry is DROPPED; surviving 0, 2, 3, 4 are kept.
  expect(resources[1]).toEqual({ kind: ResourceKind.DROPPED })

  const joined = joinSpawnResources(
    resources as CommittedResource[],
    attachment,
    () => {
      throw new Error("unexpected pipe bind")
    },
    bindings,
    (cursor) =>
      cursor.id === "cursor-hosts-b" && cursor.installer === PARENT
        ? siblingSynthOffsetSab
        : undefined,
  )
  const tokenFor = (fd: number) => {
    const binding = bindings.find((b) => b.fd === fd)
    expect(binding).toBeDefined()
    return { binding: binding!, token: joined[binding!.reference] as Record<string, unknown> }
  }

  // Surviving opaque host attachment matched by incarnation and shared with its post-reserve dup.
  expect(tokenFor(opaqueFd).token).toBe(survivingHostToken)
  expect(tokenFor(14).binding.reference).toBe(tokenFor(opaqueFd).binding.reference)
  // Stale fd 8 replaced by regular file at fd 8.
  expect(tokenFor(staleFd).token).toMatchObject({
    kind: "filesystem",
    resource: NodeKinds.FILE,
    kernelFd: staleFd,
  })
  // Directory keeps its preopen, rights, and shares dirCursorSab with its dup at fd 15.
  expect(tokenFor(dirFd).binding.preopen).toBe("/dir")
  expect(tokenFor(dirFd).token.ofd).toBe(dirCursorSab)
  expect(tokenFor(15).token.ofd).toBe(dirCursorSab)
  expect(tokenFor(15).token.kernelFd).toBe(15)
  const codec = createFilesystemDescriptorCodec(identity)
  for (const fd of [dirFd, 15]) {
    const { resource } = codec.import(tokenFor(fd).token, childUnit.pid)
    if (resource.kind !== NodeKinds.DIRECTORY) throw new Error("expected a directory")
    expect(resourceOfdId(resource)).toBe(resourceOfdId(directory))
  }
  // Matched TTY keeps reserve-time fdflags SAB; sibling-opened TTY gets fresh transfer + NONBLOCK.
  expect(tokenFor(ttyAFd).token.fdflags).toBe(ttyAFdflagsSab)
  expect(tokenFor(ttyBFd).binding.cloexec).toBe(true)
  expect(tokenFor(ttyBFd).token.endpointId).toBe(ttyB.endpointId)
  expect(Atomics.load(new Int32Array(tokenFor(ttyBFd).token.fdflags as SharedArrayBuffer), 0)).toBe(
    FDFLAG_NONBLOCK,
  )
  // Matched synthetic file keeps reserve offset SAB with updated fdflags; sibling synthetic file gets resolved cursor SAB.
  expect(tokenFor(synthAFd).token.offset).toBe(synthAOffsetSab)
  expect(tokenFor(synthAFd).token.fdflags).toBe(FDFLAG_NONBLOCK)
  expect(tokenFor(synthBFd).token.offset).toBe(siblingSynthOffsetSab)
  // Sibling-opened runtime terminal synthesizes a web-terminal token.
  expect(tokenFor(termFd).token).toEqual({ kind: "web-terminal", target: 1 })

  await releasePreparedResources(prepared, true, ContextRelease.STAGE, snapshotHost(kernel))
})

async function forkDirectory(stale = false) {
  const { source, parent, kernel } = await createSnapshotEnv()
  const options = { access: "read", directory: true } as const
  const fd = await parent.open("/", options)
  const incarnation = source.fds.require(fd).slotIncarnation
  if (stale) {
    await parent.closeFd(fd)
    expect(await parent.open("/", options)).toBe(fd)
    expect(source.fds.require(fd).slotIncarnation).not.toBe(incarnation)
  }
  await parent.dup2(fd, 15)
  const staged = await kernel.stageContext({
    parentContextKey: PARENT,
    childContextKey: CHILD,
    task: FORK_TASK,
    ...FORK_SNAPSHOT,
  })
  const { resources, bindings } = finalizeForkSnapshot(
    [
      {
        fd,
        reference: 0,
        sourceSlot: { fd, incarnation },
        rightsBase: RIGHT_PATH_OPEN,
        rightsInheriting: 0n,
      },
    ],
    [{ kind: ResourceKind.VFS, resource: NodeKinds.DIRECTORY, kernelFd: fd }],
    staged,
  )
  return (attachment?: SpawnAttachment) =>
    joinSpawnResources(
      resources as CommittedResource[],
      attachment,
      () => {
        throw new Error("unexpected pipe bind")
      },
      bindings,
    )
}

const invalidDirectories: [string, SpawnAttachment | undefined][] = [
  ["absent attachment", undefined],
  ["absent entry", { entries: [null] }],
  ["wrong entry kind", { entries: [{ kind: ResourceKind.PLAIN, token: null }] }],
  ["missing OFD cell", { entries: [{ kind: ResourceKind.VFS }] }],
  [
    "short OFD cell",
    {
      entries: [
        { kind: ResourceKind.VFS, ofd: new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT) },
      ],
    },
  ],
]
test.each(invalidDirectories)("a matched fork directory rejects %s", async (_label, attachment) => {
  const join = await forkDirectory()
  expect(() => join(attachment)).toThrow(expect.objectContaining({ errno: ProcessErrno.INVAL }))
})

test("a replacement directory and its alias ignore the stale attachment", async () => {
  const join = await forkDirectory(true)
  const tokens = join({ entries: [null] })
  expect(tokens).toEqual(
    [0, 15].map((kernelFd) => ({ kind: "filesystem", resource: NodeKinds.DIRECTORY, kernelFd })),
  )
})

async function verifyUnrepresentableRollback(lanes: RelayLanes) {
  const { a, sharedFs, identity, pipe } = lanes
  const heldPipe = pipe()
  const reserve = exportReserveRequest(lanes, 1)

  await withForkLane(sharedFs, identity, async (kernel, req) => {
    const { image, root, ttys, ttyCaller } = makeOwnerWithUniqueTtys(identity.contextKey)
    const tty = ttys.openPtmx(ttyCaller, 0)
    const opaqueInstalled = a.fs.descriptorControl.installEndpoint(
      {
        slotKind: SlotKind.DEVICE,
        endpointId: deviceEndpointId(DeviceEndpoint.HOST_STREAM, HostStreamUnit.OPAQUE),
        secondary: false,
      },
      { base: RIGHT_FD_WRITE, inheriting: 0n },
      false,
    )
    const ttyInstalled = a.fs.descriptorControl.installEndpoint(
      {
        slotKind: SlotKind.TTY,
        endpointId: tty.endpointId,
        secondary: false,
      },
      { base: RIGHT_FD_READ | RIGHT_FD_WRITE, inheriting: 0n },
      false,
    )
    expect(typeof opaqueInstalled).toBe("object")
    expect(typeof ttyInstalled).toBe("object")
    const childUnit = reserveForkChild(image.root)
    Atomics.store(
      new Int32Array(image.root.vfsAllocator),
      IdentityCounter.NEXT_CONTEXT,
      req.childContextKey,
    )
    const prepared = prepareSpawnResources(
      image,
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
      image,
      prepared,
      undefined,
      true,
      snapshotHost(kernel),
      stage,
      FORK_SNAPSHOT,
    )
    expect(() => materializeStagedBindings(image, prepared, stage)).toThrow(
      expect.objectContaining({ errno: ProcessErrno.NOTSUP }),
    )
    const released = await releasePreparedResources(
      prepared,
      true,
      ContextRelease.FENCE,
      snapshotHost(kernel),
    )
    expect(released).toBe(true)
    expect(a.call("fd_close", heldPipe.write)).toBe(SUCCESS)
    await eventually(() => tryReadA(a, heldPipe.read), 0)
    expect(ttys.activeTransferCount).toBe(0)
  })
}

test(
  "refuses unrepresentable transfers with proven rollback and zero leaked pipe or TTY holds",
  () => withRelayLanes(verifyUnrepresentableRollback),
  TEST_CAP_MS,
)

test("refuses unmatched unrelayed pipe and synthetic file without shared cursor", async () => {
  const { source, kernel } = await createSnapshotEnv()
  const { image, root } = makeOwnerWithUniqueTtys(PARENT)
  const emptyReq = checkedRequest({
    executable: "/bin/sh",
    argv: ["sh"],
    env: {},
    cwd: "/",
    fds: [],
    job: 1,
    exactDescriptors: true,
    bindings: [],
    resources: [],
    launchData: false,
  })

  // Case 1: synthetic file without cursor.
  const synthFd = source.fds.installEndpoint({
    kind: SlotKind.DEVICE,
    endpointId: deviceEndpointId(
      DeviceEndpoint.SYNTHETIC_FILE,
      syntheticFileCode(SyntheticFile.HOSTS),
    ),
    secondary: false,
    cloexec: false,
    grant: { base: RIGHT_FD_READ, inheriting: 0n },
  })
  const child1 = reserveForkChild(image.root)
  Atomics.store(new Int32Array(image.root.vfsAllocator), IdentityCounter.NEXT_CONTEXT, CHILD)
  const prepared1 = prepareSpawnResources(
    image,
    child1.pid,
    directoryState(root).job,
    JobLifetime.INDEPENDENT,
    "process",
    "/",
    undefined,
    emptyReq,
    { deferValidation: true },
  )
  const stage1: PreparedStage = {}
  await runStagePhase(
    image,
    prepared1,
    undefined,
    true,
    snapshotHost(kernel),
    stage1,
    FORK_SNAPSHOT,
  )
  expect(() => materializeStagedBindings(image, prepared1, stage1)).toThrow(
    expect.objectContaining({ errno: ProcessErrno.NOTSUP }),
  )
  await releasePreparedResources(prepared1, true, ContextRelease.FENCE, snapshotHost(kernel))
  source.fds.close(synthFd)

  // Case 2: unrelayed pipe end without reserve-time export.
  const pipeFd = source.fds.installEndpoint({
    kind: SlotKind.PIPE,
    endpointId: 0,
    secondary: false,
    cloexec: false,
    grant: { base: RIGHT_FD_READ, inheriting: 0n },
  })
  const child2 = reserveForkChild(image.root)
  Atomics.store(new Int32Array(image.root.vfsAllocator), IdentityCounter.NEXT_CONTEXT, SECOND_CHILD)
  const prepared2 = prepareSpawnResources(
    image,
    child2.pid,
    directoryState(root).job,
    JobLifetime.INDEPENDENT,
    "process",
    "/",
    undefined,
    emptyReq,
    { deferValidation: true },
  )
  const stage2: PreparedStage = {}
  await runStagePhase(
    image,
    prepared2,
    undefined,
    true,
    snapshotHost(kernel),
    stage2,
    FORK_SNAPSHOT,
  )
  expect(() => materializeStagedBindings(image, prepared2, stage2)).toThrow(
    expect.objectContaining({ errno: ProcessErrno.NOTSUP }),
  )
  await releasePreparedResources(prepared2, true, ContextRelease.FENCE, snapshotHost(kernel))
  source.fds.close(pipeFd)
})

test("provisional SCM_RIGHTS transfers and per-call borrows are excluded until committed", async () => {
  const { table, source, parent, kernel } = await createSnapshotEnv()
  const stableFd = await parent.open("/stable", CREATE_RW)
  const borrowedFd = await parent.open("/borrowed", CREATE_RW)
  const sentFileFd = await parent.open("/sent-via-scm", CREATE_RW)

  let pauseOnInstall = false
  let releaseReserve!: () => void
  const reservePaused = Promise.withResolvers<void>()
  const reserveGate = new Promise<void>((resolve) => {
    releaseReserve = resolve
  })
  const controller = new PipeController({ capacity: 64 })
  const sharedHandle = controller.sharedHandle()
  const pipeReservation = controller.retain(PARENT_PID, PipeDirection.READ)
  const transfers = new SocketTransfers(
    table,
    {
      server: async () => ({
        adoptServicePipe: () => {
          const readRing = {
            kind: "pipe-ring" as const,
            installer: PARENT,
            holdId: 1n,
            direction: PipeDirection.READ,
            kernelOwned: true,
            ring: {
              pipeId: sharedHandle.id,
              pid: pipeReservation.pid,
              slot: pipeReservation.slot,
              incarnation: pipeReservation.incarnation,
              directoryWake: false,
            },
          }
          const writeRing = { ...readRing, holdId: 2n, direction: PipeDirection.WRITE }
          return [readRing, writeRing] as const
        },
      }),
      inherit: async () => {
        if (pauseOnInstall) {
          reservePaused.resolve()
          await reserveGate
        }
        return {
          pipeId: sharedHandle.id,
          pid: pipeReservation.pid,
          slot: pipeReservation.slot,
          incarnation: pipeReservation.incarnation,
        }
      },
      retire: () => Promise.resolve(),
    } as never,
    {} as never,
    {} as never,
    {} as never,
  )

  const contextRef = { contextKey: PARENT, contextIncarnation: source.incarnation }
  // Queue a regular file transfer batch (not yet installed).
  const retainFileResp = await transfers.dispatch({
    type: KernelRequestType.RETAIN_TRANSFER_FDS,
    id: 1,
    params: {
      token: "batch-file",
      source: {
        context: contextRef,
        slots: [
          { fd: sentFileFd, slotIncarnation: source.fds.require(sentFileFd).slotIncarnation },
        ],
      },
    },
  })
  expect(retainFileResp.response.ok).toBe(true)

  // Create a transfer pipe handle, retain it as a batch, and start installReceivedFds paused mid-reserve.
  const createPipeResp = await transfers.dispatch({
    type: KernelRequestType.CREATE_TRANSFER_PIPE,
    id: 2,
    params: sharedHandle,
  })
  expect(createPipeResp.response.ok).toBe(true)
  const pipeHandles = (createPipeResp.response as { result: { read: string; write: string } })
    .result
  const retainPipeResp = await transfers.dispatch({
    type: KernelRequestType.RETAIN_TRANSFER_FDS,
    id: 3,
    params: { token: "batch-pipe", source: { handles: [pipeHandles.read] } },
  })
  expect(retainPipeResp.response.ok).toBe(true)

  pauseOnInstall = true
  const installInFlight = transfers.dispatch({
    type: KernelRequestType.INSTALL_RECEIVED_FDS,
    id: 4,
    params: {
      token: "batch-pipe",
      transaction: "tx-pipe",
      context: contextRef,
      cloexec: false,
      capacity: 4,
    },
  })
  await reservePaused.promise

  // Take a per-call borrow on borrowedFd and close borrowedFd while the borrow is live.
  const borrowedEntry = source.fds.require(borrowedFd)
  let borrowRetained = false
  const borrow: DescriptorBorrow = {
    entries: [borrowedEntry],
    get retained() {
      return borrowRetained
    },
    lookup: (fd: number) => (fd === borrowedFd ? borrowedEntry : undefined),
    promote: () => {
      if (borrowRetained) return
      borrowedEntry.ofd.retain()
      borrowRetained = true
    },
  }
  source.fds.borrow(borrow)
  await parent.closeFd(borrowedFd)
  expect(borrow.retained).toBe(true)

  // Fork snapshot must exclude: queued file batch, provisional reserved pipe slot, and closed borrowedFd.
  const staged1 = await kernel.stageContext({
    parentContextKey: PARENT,
    childContextKey: CHILD,
    task: FORK_TASK,
    ...FORK_SNAPSHOT,
  })
  expect(staged1.forkSlots!.map((slot) => slot.fd)).toEqual([stableFd, sentFileFd])
  await kernel.retireStagedContext(CHILD)

  source.fds.releaseBorrow(borrow)
  releaseReserve()
  await installInFlight

  // Now commit the queued file batch before a second fork cut -> it IS inherited in the second child.
  const committedResp = await transfers.dispatch({
    type: KernelRequestType.INSTALL_RECEIVED_FDS,
    id: 5,
    params: {
      token: "batch-file",
      transaction: "tx-file",
      context: contextRef,
      cloexec: true,
      capacity: 4,
    },
  })
  expect(committedResp.response.ok).toBe(true)
  const received = (committedResp.response as { result: { slots: { fd: number }[] } }).result.slots
  expect(received).toHaveLength(1)
  const receivedFd = received[0]!.fd

  const staged2 = await kernel.stageContext({
    parentContextKey: PARENT,
    childContextKey: SECOND_CHILD,
    task: { taskPid: 78 },
    ...FORK_SNAPSHOT,
  })
  const receivedSlot = staged2.forkSlots!.find((slot) => slot.fd === receivedFd)
  expect(receivedSlot).toBeDefined()
  expect(receivedSlot!.cloexec).toBe(true)
  expect(receivedSlot!.resource.kind).toBe(StageForkResourceKind.FILE)
  await kernel.retireStagedContext(SECOND_CHILD)
  await transfers.dispatch({
    type: KernelRequestType.RELEASE_TRANSFER_FDS,
    id: 6,
    params: "batch-file",
  })
  await transfers.dispatch({
    type: KernelRequestType.RELEASE_TRANSFER_FDS,
    id: 7,
    params: "batch-pipe",
  })
  controller.dispose()
})

test("fork snapshot shares flock and OFD locks while keeping POSIX record locks on parent", async () => {
  const { table, parent, kernel } = await createSnapshotEnv()
  const primary = await parent.open("/locked-snapshot", CREATE_RW)
  const siblingOfd = await parent.open("/locked-snapshot", { access: "readwrite" })
  const recordLock = { style: "posix", type: "exclusive", start: 0n, length: 8n } as const
  const ofdLock = { style: "ofd", type: "exclusive", start: 8n, length: 8n } as const
  await parent.fcntlLock(primary, recordLock)
  await parent.fcntlLock(primary, ofdLock)
  await parent.flock(primary, "exclusive")

  const staged = await kernel.stageContext({
    parentContextKey: PARENT,
    childContextKey: CHILD,
    task: FORK_TASK,
    ...FORK_SNAPSHOT,
  })
  expect(staged.forkSlots!.map((slot) => slot.fd)).toEqual([primary, siblingOfd])
  const copy = table.requireProcess(CHILD)
  const child = envs[envs.length - 1]!.attachGuest(copy.caller).client
  table.publishProcess(CHILD)

  // Process-scoped POSIX record lock stays owned by PARENT_PID; child is blocked.
  expect((await child.fcntlGetLock(primary, recordLock))?.pid).toBe(PARENT_PID)
  await expect(child.fcntlLock(primary, recordLock)).rejects.toMatchObject({ errno: Errno.EAGAIN })
  // OFD lock and flock are shared via the cloned open file description.
  expect(await child.fcntlGetLock(primary, ofdLock)).toBeUndefined()
  expect(await child.fcntlGetLock(siblingOfd, ofdLock)).toBeDefined()
  await child.flock(primary, "unlock")
  await parent.flock(siblingOfd, "exclusive", true)
  await child.fcntlLock(primary, { ...ofdLock, type: "unlock" })
  expect(await parent.fcntlGetLock(siblingOfd, ofdLock)).toBeUndefined()
  // Closing siblingOfd in child leaves parent's POSIX record lock intact.
  await child.closeFd(siblingOfd)
  expect((await child.fcntlGetLock(primary, recordLock))?.pid).toBe(PARENT_PID)
})

test("request codec round-trips binding sourceSlot and rejects malformed sourceSlot", () => {
  const frame = encodeOwnerRequest({
    executable: "/bin/sh",
    argv: ["sh"],
    env: {},
    cwd: "/",
    job: 1,
    fds: [],
    exactDescriptors: true,
    bindings: [
      {
        fd: 3,
        reference: 0,
        rightsBase: RIGHT_FD_READ,
        rightsInheriting: 0n,
        cloexec: true,
        sourceSlot: { fd: 3, incarnation: 42 },
      },
      {
        fd: 4,
        reference: 0,
        rightsBase: RIGHT_FD_READ,
        rightsInheriting: 0n,
      },
    ],
    resources: [{ kind: ResourceKind.PLAIN, token: null }],
    launchData: false,
  })
  const decoded = decodeOwnerRequestFrame(frame)
  expect(decoded.kind).toBe(OwnerRequestKind.SPAWN)
  if (decoded.kind !== OwnerRequestKind.SPAWN) throw new Error("expected spawn")
  expect(decoded.body.bindings[0]!.sourceSlot).toEqual({ fd: 3, incarnation: 42 })
  expect(decoded.body.bindings[1]!.sourceSlot).toBeUndefined()
  expect(() =>
    encodeOwnerRequest({
      executable: "/bin/sh",
      argv: ["sh"],
      env: {},
      cwd: "/",
      job: 1,
      fds: [],
      bindings: [
        {
          fd: 3,
          reference: 0,
          rightsBase: RIGHT_FD_READ,
          rightsInheriting: 0n,
          sourceSlot: { fd: -1, incarnation: 1 },
        },
      ],
      resources: [{ kind: ResourceKind.PLAIN, token: null }],
      launchData: false,
    }),
  ).toThrow(ProcessError)
})

async function forkWriterAliases(lanes: RelayLanes, narrowFirst: boolean, closeFirst: boolean) {
  const { a, sharedFs, identity, startLane } = lanes
  const { read, write } = lanes.pipe()
  const high = RUNTIME_FD_BASE - 1
  const descriptors = a.wasi.descriptors
  expect(descriptors.dupTo(write, high, true)).toBe(high)
  const denied = narrowFirst ? write : high
  const allowed = narrowFirst ? high : write
  expect(descriptors.setRights(denied, 0n, 0n)).toBe(SUCCESS)
  await withForkLane(sharedFs, identity, async (kernel, req) => {
    const result = await kernel.stageContext({ ...req, forkSnapshot: true })
    const byFd = new Map(result.forkSlots!.map((slot) => [slot.fd, slot]))
    expect(byFd.get(denied)?.grant.base).toBe(0n)
    expect(byFd.get(allowed)!.grant.base & RIGHT_FD_WRITE).toBe(RIGHT_FD_WRITE)
    expect(byFd.get(denied)?.description).toBe(byFd.get(allowed)?.description)
    expect(a.call("fd_close", write)).toBe(SUCCESS)
    expect(a.call("fd_close", high)).toBe(SUCCESS)
    const child = await sharedFs.attachSpawned(identity, {
      contextKey: req.childContextKey,
      parentContextKey: identity.contextKey,
      parentCaller: identity.caller,
      task: req.task,
      cloned: true,
    })
    child.publish()
    const lane = await startLane(sharedFs.connect(child.identity))
    expect((await written(lane, denied, "denied")).errno).toBe(ENOTCAPABLE)
    expect(await written(lane, allowed, "ok")).toEqual({ errno: SUCCESS, written: 2 })
    await eventually(() => tryReadA(a, read), "ok")
    expect(await closed(lane, closeFirst ? write : high)).toEqual({ errno: SUCCESS })
    expect(tryReadA(a, read)).toBe(-EAGAIN)
    expect(await closed(lane, closeFirst ? high : write)).toEqual({ errno: SUCCESS })
    await eventually(() => tryReadA(a, read), 0)
  })
}

for (const narrowFirst of [true, false]) {
  for (const closeFirst of [true, false]) {
    test(
      `threaded fork narrows the ${narrowFirst ? "low" : "high"} writer and closes the ${closeFirst ? "low" : "high"} alias first`,
      () => withRelayLanes((lanes) => forkWriterAliases(lanes, narrowFirst, closeFirst)),
      TEST_CAP_MS,
    )
  }
}

test("an inherited directory keeps its original lock identity when its lane changes", () => {
  const cells = new SharedArrayBuffer(DIRECTORY_OFD_BYTES)
  const first = { kind: NodeKinds.DIRECTORY, handle: 10 }
  const restored = { kind: NodeKinds.DIRECTORY, handle: 12 }
  let detached = false
  const lane = {
    ...createTestVfsIdentity(),
    get owner() {
      if (detached) throw new Error("consulted a detached lane")
      return 17
    },
  }
  shareDirectoryOfd(first, lane, cells)
  detached = true
  shareDirectoryOfd(restored, createTestVfsIdentity(), cells)
  const id = resourceOfdId(first)
  expect(id).toStartWith("17:")
  expect(resourceOfdId(restored)).toBe(id)
})
