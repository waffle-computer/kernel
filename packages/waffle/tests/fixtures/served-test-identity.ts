import { FsContextTable } from "../../vfs/kernel/process-table.js"
import { VfsEngine } from "../../vfs/engine.js"
import { VfsKernelDispatcher } from "../../vfs/transport/kernel-dispatcher.js"
import { LaneSupervisor } from "../../vfs/transport/supervisor.js"
import type { VfsConnection, VfsIdentity } from "../../vfs/runtime-bridge.js"
import { connectTestIdentity } from "./vfs-test-identity.js"

/**
 * Connect `identity` to a kernel of its own with nothing mounted, for fixtures that start real
 * Workers: each asks the kernel for its clock before it runs guest code. `park` is the word the
 * Worker sleeps on, which the kernel wakes. `ports` gets both ends, for the caller to close.
 */
export function connectServedIdentity(
  identity: VfsIdentity,
  park: { readonly sab: SharedArrayBuffer } | undefined,
  ports: MessagePort[],
): VfsConnection {
  const engine = new VfsEngine()
  const supervisor = new LaneSupervisor({ ownerEpoch: identity.ownerEpoch })
  const dispatcher = new VfsKernelDispatcher(engine, supervisor, {
    processTable: new FsContextTable(engine),
  })
  const { client, server } = connectTestIdentity(identity)
  ports.push(client.port, server.port)
  const { view } = supervisor.registerExternalLane(identity.laneId, identity.sab)
  dispatcher.attachLane(view, server.port, {
    caller: identity.caller,
    slotTable: identity.slotTable,
    ...(park ? { park: park.sab } : {}),
  })
  return client
}
