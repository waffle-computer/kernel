import { isWorkerTtyDescriptorToken } from "../../../proc/worker-pipes.js"
import type { WorkerProcessTransport } from "../../../proc/worker-client.js"
import { OwnerControlType } from "../../../proc/owner/message-types.js"
import type { OwnerControlMessage } from "../../../proc/owner/service.js"
import type { VfsIdentity } from "../../../vfs/runtime-bridge.js"
import type { OwnerImageRegistration } from "../process-owner.js"

export function imageRegistration(
  key: number,
  root: number,
  transport: WorkerProcessTransport,
  filesystem: VfsIdentity,
  extra?: OwnerImageRegistration,
  fault?: SharedArrayBuffer,
): Omit<Extract<OwnerControlMessage, { type: typeof OwnerControlType.IMAGE }>, "lane" | "body"> {
  const ttyTransfers: number[] = []
  for (const resource of transport.resources) {
    if (isWorkerTtyDescriptorToken(resource) && resource.transferId !== undefined)
      ttyTransfers.push(resource.transferId)
  }
  return {
    type: OwnerControlType.IMAGE,
    ...(fault && extra?.parkLane
      ? {
          diagnostic: {
            slots: new Int32Array(filesystem.slotTable),
            revocations: filesystem.revocations,
            fault,
            claimant: extra.exitClaimant,
          },
        }
      : {}),
    ...(extra?.continuation ? { continuation: true as const } : {}),
    ...(extra?.sleepWake ? { sleepWake: extra.sleepWake } : {}),
    ...(extra?.restore ? { restore: extra.restore } : {}),
    key,
    root,
    directory: transport.directory,
    slot: transport.slot,
    pid: transport.pid,
    generation: transport.generation,
    contextKey: filesystem.contextKey,
    vfsLaneId: filesystem.laneId,
    caller: filesystem.caller,
    ...(transport.cgroup === undefined ? {} : { cgroup: transport.cgroup }),
    ...(transport.hostPrograms === undefined ? {} : { hostPrograms: transport.hostPrograms }),
    ...(transport.commandTransfer ? { commandTransfer: transport.commandTransfer } : {}),
    ...(ttyTransfers.length ? { ttyTransfers } : {}),
  }
}
