import type { VfsEngine } from "../../vfs/engine.js"
import { FsContextTable } from "../../vfs/kernel/process-table.js"
import { VfsGuestClient } from "../../vfs/transport/guest-client.js"
import { VfsKernelDispatcher } from "../../vfs/transport/kernel-dispatcher.js"
import type { LazyPathLookup } from "../../vfs/transport/kernel-lazy-paths.js"
import { LANE_TOTAL_BYTES, WORD_OWNER_EPOCH } from "../../vfs/transport/lane-layout.js"
import { LaneSupervisor } from "../../vfs/transport/supervisor.js"
import { ROOT_CALLER } from "../../vfs/types.js"

/** A guest client on a kernel dispatcher in the same thread, with `lazyPaths` for its loader. */
export function inProcessDispatcher(
  engine: VfsEngine,
  lazyPaths: LazyPathLookup,
  closeExtra: () => Promise<void>,
) {
  const processTable = new FsContextTable(engine)
  const supervisor = new LaneSupervisor()
  const dispatcher = new VfsKernelDispatcher(engine, supervisor, { processTable, lazyPaths })
  const sab = new SharedArrayBuffer(LANE_TOTAL_BYTES)
  Atomics.store(new Int32Array(sab), WORD_OWNER_EPOCH, 1)
  const { port1, port2 } = new MessageChannel()
  const admitted = supervisor.registerExternalLane(1, sab)
  dispatcher.attachLane(admitted.view, port1, { caller: { ...ROOT_CALLER, contextKey: 1 } })
  const client = new VfsGuestClient({
    laneId: 1,
    sab,
    doorbellPort: port2,
    caller: { ...ROOT_CALLER, contextKey: 1 },
    ownerEpoch: 1,
  })
  const close = async () => {
    client.close()
    await dispatcher.close()
    await closeExtra()
  }
  return { client, supervisor, close }
}
