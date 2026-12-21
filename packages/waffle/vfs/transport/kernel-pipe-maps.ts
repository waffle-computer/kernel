import { isRuntimeFd } from "../../core/fd-numbering.js"
import { postPortMessage } from "../../proc/intrinsics/host.js"
import type { DescriptionCellBinding } from "../kernel/endpoint-resource.js"
import type { CanonicalOfd, ProcessFdEntry, ProcessFdTable } from "../kernel/ofd.js"
import { OfdResourceKind } from "../kernel/ofd-resource-kind.js"
import type { FsContext } from "../kernel/process-table.js"
import type { InitialPipeMap } from "../worker/protocol.js"
import type { AttachedLaneState } from "./dispatcher-state.js"
import type { EndpointRelayServer } from "./kernel-ops-relay.js"
import { LanePortMessage } from "./lane-layout.js"

export function pipeFlags(
  server: EndpointRelayServer,
  ofd: CanonicalOfd,
  flags: DescriptionCellBinding,
) {
  return server.flags({
    cellId: flags.id,
    installer: flags.installer,
    descriptionId: ofd.id,
    open: () => !ofd.isClosed,
  })
}

type HeldRing = NonNullable<ReturnType<ProcessFdTable["heldRing"]>>

/** Inheritance and the first relay operation already mapped this hold. Never reserve here. */
async function pipeMap(
  state: AttachedLaneState,
  proc: FsContext,
  entry: ProcessFdEntry,
  held: HeldRing,
  server: EndpointRelayServer,
): Promise<InitialPipeMap | undefined> {
  const { rootPid, attachGeneration } = state
  const { ofd, fd, slotIncarnation } = entry
  const resource = ofd.resource
  if (resource.kind !== OfdResourceKind.PIPE_END || resource.fifo || held.kernelOwned) return
  if (rootPid === undefined || held.ring.pid !== proc.taskPid) return
  const handle = await server.mappedHandle(held.holdId, {
    pid: proc.taskPid,
    laneId: state.view.laneId,
    attachGeneration,
  })
  if (!handle || handle.rootPid !== rootPid || handle.id !== held.ring.pipeId) return
  const flags = resource.flags && (await pipeFlags(server, ofd, resource.flags))
  if (state.detached || state.activeContextKey !== proc.contextKey || proc.fds.get(fd) !== entry)
    return
  return {
    type: LanePortMessage.MAP_PIPE,
    attachGeneration,
    fd,
    slotIncarnation,
    descId: ofd.slotDescId,
    handle,
    ring: held.ring,
    direction: held.direction,
    fdflags: flags?.buffer as SharedArrayBuffer | undefined,
  }
}

/** A failed optional mapping leaves the existing relay in charge of that slot. */
export async function launchPipeMaps(
  state: AttachedLaneState,
  proc: FsContext,
  relay: (() => Promise<EndpointRelayServer>) | undefined,
): Promise<readonly InitialPipeMap[] | undefined> {
  if (!relay) return
  const pending: Promise<InitialPipeMap | undefined>[] = []
  for (const entry of proc.fds.heldEntries()) {
    if (isRuntimeFd(entry.fd) || entry.ofd.resource.kind !== OfdResourceKind.PIPE_END) continue
    const held = proc.fds.heldRing(entry.ofd)
    if (!held || held.kernelOwned) continue
    const mapped = relay().then((server) => pipeMap(state, proc, entry, held, server))
    pending.push(mapped.catch(() => undefined))
  }
  if (!pending.length) return
  const maps = (await Promise.all(pending)).filter((entry) => entry !== undefined)
  if (state.detached || !maps.length) return
  for (const map of maps) state.sentPipeMaps.set(map.fd, map.slotIncarnation)
  return maps
}

/** A live sibling may be in synchronous Wasm. Never hold its reply for port delivery. */
export function offerPipeMap(
  state: AttachedLaneState,
  proc: FsContext,
  entry: ProcessFdEntry,
  held: HeldRing,
  server: EndpointRelayServer,
): void {
  const { port } = state
  if (
    !port ||
    state.detached ||
    held.kernelOwned ||
    state.rootPid === undefined ||
    held.ring.pid !== proc.taskPid
  )
    return
  const sent = state.sentPipeMaps
  const { fd, slotIncarnation } = entry
  if (sent.get(fd) === slotIncarnation) return
  sent.set(fd, slotIncarnation)
  void pipeMap(state, proc, entry, held, server)
    .then((map) => {
      if (map && !state.detached && sent.get(fd) === slotIncarnation) postPortMessage(port, map)
    })
    .catch(() => {
      // A closing port or missing cell cannot change the result of the transfer.
    })
}
