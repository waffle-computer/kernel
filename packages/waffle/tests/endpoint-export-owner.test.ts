import { expect, test } from "bun:test"
import { ExecStaging } from "../browser/process-broker/exec-staging.js"
import { createRuntimeTerminalCodec } from "../browser/runtime-terminals.js"
import { SUCCESS } from "../core/control/errno.js"
import { RIGHT_FD_READ } from "../core/rights.js"
import { SyntheticKind } from "../core/synthetic-names.js"
import { FT_CHAR } from "../core/wasi/preview1-flags.js"
import { PipeDirection } from "../core/slot-kind.js"
import {
  createFilesystemDescriptorCodec,
  isEndpointKernelFdToken,
} from "../proc/filesystem-codec.js"
import { joinSpawnResources, type CommittedResource } from "../proc/owner/attachment.js"
import { exportLegacyBindings } from "../proc/owner/exact-bindings.js"
import { LaneKernel } from "../proc/owner/kernel-lane.js"
import type { OwnerSpawnPlan } from "../proc/owner/worker-transport.js"
import {
  createWorkerProcessTransport,
  type WorkerDescriptorCodec,
  type WorkerProcessTransport,
} from "../proc/worker-client.js"
import { ProcessErrno } from "../proc/types.js"
import { createWorkerPipeCodec, WorkerPipeBroker } from "../proc/worker-pipes.js"
import type { VfsIdentity } from "../vfs/runtime-bridge.js"
import { createTestOwnerHarness } from "./fixtures/owner-spawn-harness.js"
import {
  RelayLaneOp,
  openLane,
  type DescribedImage,
  type PipeFds,
} from "./fixtures/relay-lane-ops.js"
import {
  eventually,
  PIPE_PID,
  TEST_CAP_MS,
  tryReadA,
  tryReadStream,
  withRelayLanes,
  type RelayLanes,
  type RemoteLane,
  type WriteResult,
} from "./fixtures/relay-lanes.js"

// Lane B, a Worker lane of the process lane A runs, reaches A's pipe only through the kernel's
// relay. B's spawn and exact exec still hand the pipe's ends on: the descriptor codec exports each
// as its kernel slot, the process owner or the page's exec staging clones it, the kernel gives the
// new table a ring reference of its own, and the new image's bindings adopt the clone.

/** Where the owner draws its children's fs contexts from, clear of the page's own identities. */
const CONTEXT_KEY_START = 900
/** The task of the process whose lane execs, which its successor keeps. */
const SOURCE_PID = 7101

/** Lane A's pipe, with A's stdio closed: B cannot export host streams, so only the pipe travels. */
async function pipeSeenByB(lanes: RelayLanes) {
  for (const fd of [0, 1, 2]) expect(lanes.a.call("fd_close", fd)).toBe(SUCCESS)
  const ends = lanes.pipe()
  await lanes.b.run(RelayLaneOp.READINESS, ends.write)
  return ends
}

/** A lane of `identity` in a Worker that installs `bindings` and `resources` as a launch does. */
async function launchedLane(
  lanes: RelayLanes,
  identity: VfsIdentity,
  bindings: readonly unknown[],
  resources: readonly unknown[],
): Promise<RemoteLane> {
  const lane = await lanes.startLane(lanes.sharedFs.connect(identity))
  expect(
    await lane.run(RelayLaneOp.INSTALL_BINDINGS, 0, {
      bindings: bindings as never,
      resources,
    }),
  ).toEqual({ errno: SUCCESS })
  return lane
}

/**
 * Write from `lane`'s `fd` and wait for `read` to see it, then close `fd`, the last reference to
 * the write end, and wait for EOF.
 */
async function writesThenEnds(lane: RemoteLane, fd: number, read: () => number | string) {
  expect(await lane.run<WriteResult>(RelayLaneOp.WRITE, fd, { text: "hi" })).toEqual({
    errno: SUCCESS,
    written: 2,
  })
  await eventually(read, "hi")
  expect(await lane.run(RelayLaneOp.CLOSE, fd)).toEqual({ errno: SUCCESS })
  await eventually(read, 0)
}

/**
 * How B's spawn hands on the pipe: an exact spawn of both ends, a legacy one naming the write end
 * with a file action beside it, or a legacy one naming the read end whose `dup2` file action moves
 * the write end, which the spawn does not name, onto it.
 */
const SPAWN_SHAPES = [
  { name: "exact spawn", legacy: false, dup2: false },
  { name: "legacy spawn with a file action", legacy: true, dup2: false },
  {
    name: "legacy spawn whose dup2 moves an unnamed end onto a named one",
    legacy: true,
    dup2: true,
  },
] as const

for (const { name, legacy, dup2 } of SPAWN_SHAPES) {
  test(
    `B's ${name} through the process owner gives its child A's pipe end`,
    async () => {
      await withRelayLanes(async (lanes) => {
        const { a, sharedFs, identity } = lanes
        const { read, write } = await pipeSeenByB(lanes)
        const harness = createTestOwnerHarness(
          sharedFs,
          identity,
          a.wasi.descriptors,
          createFilesystemDescriptorCodec(a.fs),
          CONTEXT_KEY_START,
        )
        try {
          // The child holds the write end at the fd the spawn names.
          const childFd = dup2 ? read : write
          const plan = await lanes.b.run<OwnerSpawnPlan>(RelayLaneOp.PLAN_SPAWN, childFd, {
            transport: harness.ownerRoot,
            legacy,
            ...(dup2 ? { target: write } : {}),
          })
          const pid = await harness.publishAndAwait(plan.request)
          expect(pid).toBeGreaterThan(0)
          const launch = harness.launches[0]!
          const bindings = launch.transport.bindings.map((binding) => ({ ...binding }))
          const resources = joinSpawnResources(
            launch.transport.resources as CommittedResource[],
            plan.attachment,
            () => {
              throw new Error("no pipe is shared")
            },
            bindings,
          )
          // Each end the child binds is an endpoint slot of its own: both ends of an exact spawn,
          // the write end alone of a legacy one.
          const endpoints = bindings.filter((binding) =>
            isEndpointKernelFdToken(resources[binding.reference]),
          )
          expect(endpoints).toHaveLength(legacy ? 1 : 2)
          const attached = await sharedFs.attachSpawned(identity, {
            contextKey: launch.contextKey,
            cloned: true,
            parentContextKey: identity.contextKey,
            parentCaller: identity.caller,
            task: { taskPid: pid },
          })
          attached.publish()
          const child = await launchedLane(
            lanes,
            attached.identity as VfsIdentity,
            bindings,
            resources,
          )
          // The process's own close leaves the child's reference: the child's close is the last.
          expect(a.call("fd_close", write)).toBe(SUCCESS)
          if (!dup2) {
            await writesThenEnds(child, childFd, () => tryReadA(a, read))
            return
          }
          // The staged table also keeps the dup2 source, so EOF waits for the child's exit.
          expect(await child.run<WriteResult>(RelayLaneOp.WRITE, childFd, { text: "hi" })).toEqual({
            errno: SUCCESS,
            written: 2,
          })
          await eventually(() => tryReadA(a, read), "hi")
        } finally {
          await harness.close()
        }
      })
    },
    TEST_CAP_MS,
  )
}

test(
  "an exact exec from one lane of a process gives its successor the pipe end another lane bound",
  async () => {
    await withRelayLanes(async (lanes) => {
      const { sharedFs, identity } = lanes
      // A spawned process, so it runs for a task its successor keeps, with two lanes in Workers.
      const spawnLane = sharedFs.openSpawnLane(() => {})
      const kernel = new LaneKernel(spawnLane.sab, spawnLane.ownerEpoch)
      try {
        const contextKey = sharedFs.createIdentity().contextKey
        const task = { taskPid: SOURCE_PID }
        await kernel.spawnFds(identity.contextKey, contextKey, [], task)
        const attached = await sharedFs.attachSpawned(identity, {
          contextKey,
          cloned: true,
          parentContextKey: identity.contextKey,
          parentCaller: identity.caller,
          task,
        })
        attached.publish()
        const source = attached.identity as VfsIdentity
        const binder = await lanes.startLane(sharedFs.connect(source))
        const execer = await lanes.startLane(sharedFs.connectSibling(source))
        // Only the binder maps the pipe: it installs both ends in its own realm.
        const controller = lanes.servedPipe()
        const reader = controller.retain(PIPE_PID, PipeDirection.READ)
        const pipe = {
          read: controller.retain(PIPE_PID, PipeDirection.READ).handle(),
          write: controller.retain(PIPE_PID, PipeDirection.WRITE).handle(),
        }
        const { write } = await binder.run<PipeFds>(RelayLaneOp.PIPE, 0, { pipe })
        await execer.run(RelayLaneOp.READINESS, write)
        const described = await execer.run<DescribedImage>(RelayLaneOp.DESCRIBE_EXEC, 0)
        expect(described.resources.filter(isEndpointKernelFdToken)).toHaveLength(2)
        const codec = {} as WorkerDescriptorCodec
        const staging = new ExecStaging(sharedFs, new WorkerPipeBroker(), { discard: () => codec })
        const transport = createWorkerProcessTransport({ pid: SOURCE_PID, job: 1, cwd: "/" })
        const successor = { ...transport, bindings: described.bindings, exactDescriptors: true }
        const staged = await staging.reserve(
          successor,
          { ...transport, data: { filesystem: source } },
          described.resources,
          () => true,
        )
        await staged.populate()
        await staging.publish(successor)
        const image = await launchedLane(
          lanes,
          (successor.data as { readonly filesystem: VfsIdentity }).filesystem,
          successor.bindings,
          successor.resources,
        )
        // The source's own close leaves the successor's reference: its close is the last.
        expect(await binder.run(RelayLaneOp.CLOSE, write)).toEqual({ errno: SUCCESS })
        await writesThenEnds(image, write, () => tryReadStream(reader))
      } finally {
        await sharedFs.fenceSpawnLane(spawnLane.laneId)
        sharedFs.releaseSpawnLane(spawnLane.laneId)
      }
    })
  },
  TEST_CAP_MS,
)

async function execDevice(lanes: RelayLanes, exactDescriptors: boolean) {
  const { a, sharedFs, identity } = lanes
  for (const fd of [0, 1, 2]) expect(a.call("fd_close", fd)).toBe(SUCCESS)
  const codec = createFilesystemDescriptorCodec(a.fs)
  const source = createWorkerProcessTransport({ pid: SOURCE_PID, job: 1, cwd: "/" })
  const successor = { ...source, exactDescriptors }
  const device = openLane(a, "dev/zero", { rights: RIGHT_FD_READ })
  expect(device.errno).toBe(SUCCESS)
  const target = exactDescriptors ? device.fd : SINK_FD
  const described: unknown[] = []
  if (!exactDescriptors) {
    described.push(codec.export(a.wasi.descriptors.get(device.fd)!, SOURCE_PID))
    successor.bindings = [
      { fd: target, reference: 0, rightsBase: RIGHT_FD_READ, rightsInheriting: 0n },
    ]
  }
  const pipes = new WorkerPipeBroker()
  const staging = new ExecStaging(sharedFs, pipes, { discard: () => codec })
  try {
    const stage = await staging.reserve(
      successor,
      { ...source, data: { filesystem: identity } },
      described,
      () => true,
    )
    await stage.populate()
    await staging.publish(successor)
    expect(successor.bindings.map(({ fd }) => fd)).toContain(target)
    const image = await launchedLane(
      lanes,
      (successor.data as { filesystem: VfsIdentity }).filesystem,
      successor.bindings,
      successor.resources,
    )
    return await image.run(RelayLaneOp.FDSTAT, target)
  } finally {
    pipes.dispose()
  }
}

const SINK_FD = 19
for (const exact of [true, false]) {
  const selection = exact
    ? "exact exec without a prior device token"
    : "explicit exec at a different fd"
  test(
    `${selection} preserves an inherited character device`,
    async () => {
      await withRelayLanes(async (lanes) => {
        expect(await execDevice(lanes, exact)).toMatchObject({ errno: SUCCESS, filetype: FT_CHAR })
      })
    },
    TEST_CAP_MS,
  )
}

const SourceChange = {
  KEPT: "kept",
  DURING_LOOKUP: "during lookup",
  BEFORE_RESERVE: "before reserve",
} as const
type SourceChange = (typeof SourceChange)[keyof typeof SourceChange]

/**
 * Lane A maps /dev/null to another fd in an explicit exec, and another thread may move /dev/zero
 * over the source. The page carries /dev/null as a stream, not a kernel clone, so the bind before
 * the seal checks the source is still the slot lane A exported: a replaced one fails EBADF while
 * the caller can still take the error.
 */
async function execMappedDevice(lanes: RelayLanes, change: SourceChange) {
  const { a, sharedFs, identity } = lanes
  for (const fd of [0, 1, 2]) expect(a.call("fd_close", fd)).toBe(SUCCESS)
  const codec = createRuntimeTerminalCodec({
    descriptors: a.wasi.descriptors,
    fallback: createWorkerPipeCodec({ fallback: createFilesystemDescriptorCodec(a.fs) }),
  })
  const source = createWorkerProcessTransport({ pid: SOURCE_PID, job: 1, cwd: "/" })
  const successor: WorkerProcessTransport = {
    ...source,
    generation: source.generation + 1,
    bindings: [],
    resources: [],
  }
  const device = openLane(a, "dev/null", { rights: RIGHT_FD_READ })
  expect(device.errno).toBe(SUCCESS)
  const fds = [{ parent: device.fd, child: SINK_FD }]
  exportLegacyBindings(successor, { fds }, [a.wasi.descriptors.get(device.fd)!], new Map(), codec)
  const described = successor.resources
  expect(described).toEqual([{ kind: SyntheticKind.NULL_DEVICE, fdflags: 0 }])
  const replace = () => {
    const fresh = openLane(a, "dev/zero", { rights: RIGHT_FD_READ })
    expect(a.wasi.descriptors.renumber(fresh.fd, device.fd)).toBe(true)
  }
  const pipes = new WorkerPipeBroker()
  const staging = new ExecStaging(sharedFs, pipes, { discard: () => codec })
  try {
    if (change === SourceChange.BEFORE_RESERVE) replace()
    const stage = await staging.reserve(
      successor,
      { ...source, data: { filesystem: identity } },
      described,
      () => true,
    )
    expect(stage.bindsBeforeSeal).toBe(true)
    if (change === SourceChange.DURING_LOOKUP) replace()
    await stage.populate()
    return successor.bindings.map(({ fd }) => fd)
  } finally {
    await staging.discard(successor)
    pipes.dispose()
  }
}

test(
  "explicit exec binds a mapped device whose source slot is unchanged",
  async () => {
    await withRelayLanes(async (lanes) => {
      expect(await execMappedDevice(lanes, SourceChange.KEPT)).toEqual([SINK_FD])
    })
  },
  TEST_CAP_MS,
)

for (const change of [SourceChange.DURING_LOOKUP, SourceChange.BEFORE_RESERVE]) {
  test(
    `explicit exec refuses a mapped device whose source slot was replaced ${change} with EBADF`,
    async () => {
      await withRelayLanes(async (lanes) => {
        const refusal = await execMappedDevice(lanes, change).then(
          () => undefined,
          (error: unknown) => error,
        )
        expect(refusal).toMatchObject({ errno: ProcessErrno.BADF })
      })
    },
    TEST_CAP_MS,
  )
}
