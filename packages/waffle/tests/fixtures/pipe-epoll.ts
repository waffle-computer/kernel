import { EpollCtlOp, EpollEventFlag } from "../../core/wasi/event-fd-constants.js"
import { PollEvent } from "../../core/wasi/poll-event.js"
import { RIGHT_FD_READ, RIGHT_POLL_FD_READWRITE } from "../../core/rights.js"
import { SlotKind } from "../../core/slot-kind.js"
import { createEpollState, EpollRegistry } from "../../vfs/kernel/epoll.js"
import { CanonicalOfd, OfdResourceKind, ProcessFdTable } from "../../vfs/kernel/ofd.js"
import { PipeRingRelay } from "../../vfs/worker/pipe-ring-relay.js"
import type { PipeController, PipeEndpoint } from "../../proc/pipes.js"

const PID = 10
const caller = { contextKey: 1, pid: PID, isMainClaim: true } as never

/** An `EPOLLIN | EPOLLET` watch on a pipe's read end, in the kernel's own registry and relay. */
export interface PipeEdgeWatch {
  /** One `epoll_wait` with no timeout: the poll bits it reports, or 0 for no event. */
  wait(): number
  close(): void
}

export async function watchPipeEdges(
  controller: PipeController,
  reader: PipeEndpoint,
): Promise<PipeEdgeWatch> {
  const served = controller.sharedHandle()
  const relay = new PipeRingRelay({ map: async () => served, unmap() {} } as never)
  const registry = new EpollRegistry({ pipeRelay: relay })
  const fds = new ProcessFdTable(undefined, {
    lockOwnerPid: PID,
    slotTable: { capacity: 64, writeSlot() {}, clearSlot() {} } as never,
    endpointHolds: { holdsEndpoints: () => true, retire: async () => {}, ended() {} } as never,
  })
  const state = createEpollState(0)
  const epoll = new CanonicalOfd({ kind: OfdResourceKind.EPOLL, state })
  registry.bindEpollOfd(epoll)
  const { id: pipeId, pid, slot, incarnation } = reader.handle()
  const fd = fds.installEndpoint({
    kind: SlotKind.PIPE,
    secondary: false,
    endpointId: 0,
    grant: { base: RIGHT_FD_READ | RIGHT_POLL_FD_READWRITE, inheriting: 0n },
    cloexec: false,
    ring: { ring: { pipeId, pid, slot, incarnation, directoryWake: false }, installer: 1 },
  } as never)
  await registry.ctl({
    epOfd: epoll,
    targetOfd: fds.get(fd)!.ofd,
    targetFd: fd,
    op: EpollCtlOp.ADD,
    rawEvents: (EpollEventFlag.EPOLLIN | EpollEventFlag.EPOLLET) >>> 0,
    data: 1n,
    caller,
    fds,
  } as never)
  return {
    wait() {
      const { events } = registry.evaluate(state, caller, 4, true)
      const reported = events[0]?.events ?? 0
      return reported & (PollEvent.POLLIN | PollEvent.POLLHUP)
    },
    close: () => registry.releaseOfd(epoll),
  }
}
