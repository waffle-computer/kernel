import type { SharedFilesystem } from "../../browser/shared-fs.js"
import { LaneKernel } from "../../proc/owner/kernel-lane.js"
import type { VfsIdentity } from "../../vfs/runtime-bridge.js"

export const FORK_TASK = { taskPid: 77 }

export function forkStage(parentContextKey: number, childContextKey: number) {
  return { parentContextKey, childContextKey, task: FORK_TASK, dropCloexec: false }
}

export async function withForkLane<T>(
  fs: SharedFilesystem,
  parent: VfsIdentity,
  run: (kernel: LaneKernel, request: ReturnType<typeof forkStage>) => Promise<T>,
): Promise<T> {
  const lane = fs.openSpawnLane(() => {})
  const kernel = new LaneKernel(lane.sab, lane.ownerEpoch)
  try {
    return await run(kernel, forkStage(parent.contextKey, fs.createIdentity().contextKey))
  } finally {
    await fs.fenceSpawnLane(lane.laneId)
    fs.releaseSpawnLane(lane.laneId)
    await kernel.stopped()
  }
}

export async function attachFork(fs: SharedFilesystem, parent: VfsIdentity, rootPid?: number) {
  return withForkLane(fs, parent, async (kernel, request) => {
    await kernel.stageContext(request)
    const attached = await fs.attachSpawned(parent, {
      contextKey: request.childContextKey,
      parentContextKey: request.parentContextKey,
      parentCaller: parent.caller,
      task: request.task,
      cloned: true,
      rootPid,
    })
    attached.publish()
    return attached.identity as VfsIdentity
  })
}
