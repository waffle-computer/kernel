import { OwnerLaneView } from "../lane.js"
import type { MainRegistration } from "../service-messages.js"
import { ContinuationKind, type OwnerRoot, type OwnerImage } from "../spawn.js"

export function mainImage(
  root: OwnerRoot,
  message: MainRegistration,
  restored = false,
): OwnerImage {
  const threaded = restored ? ContinuationKind.PRE_EXEC : ContinuationKind.THREADED
  const profile = message.copyControl ? threaded : ContinuationKind.PRIVATE
  const lane = new OwnerLaneView({ lane: message.lane, body: message.body })
  const park =
    message.parkLane && message.parkLane.byteLength >= 4
      ? new Int32Array(message.parkLane, 0, 1)
      : undefined
  return {
    key: message.key,
    holder: message.key,
    diagnostic: message.diagnostic,
    root,
    handle: { directory: message.directory, slot: message.slot, pid: message.pid },
    generation: message.generation,
    contextKey: message.contextKey,
    ...(message.vfsLaneId === undefined ? {} : { vfsLaneId: message.vfsLaneId }),
    caller: message.caller,
    ...(message.cgroup === undefined ? {} : { cgroup: message.cgroup }),
    ...(message.hostPrograms === undefined ? {} : { hostPrograms: message.hostPrograms }),
    ...(message.commandTransfer ? { commandTransfer: message.commandTransfer } : {}),
    ...(message.hostCommand ? { hostCommand: true } : {}),
    ...(message.continuation ? { continuation: profile } : {}),
    lane,
    ...(park ? { park } : {}),
    retired: false,
    exited: false,
  }
}
