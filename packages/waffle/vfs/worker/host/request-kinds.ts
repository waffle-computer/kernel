import {
  KernelRequestType,
  kernelRequestGuard,
  type KernelRequestOf,
  type KernelWorkerRequest,
} from "../protocol.js"
import type { SocketReservationRequest } from "../socket-reservations.js"
import type { SocketScopeRequest } from "../socket-scopes.js"
import type { SocketTransferRequest } from "../socket-transfers.js"

/** Remote root method name that acts as a synchronous watch flush barrier. */
const ROOT_SYNC_METHOD = "sync"

const WATCH_FLUSH_BARRIER_REQUESTS: ReadonlySet<KernelWorkerRequest["type"]> = new Set([
  KernelRequestType.SYNC,
  KernelRequestType.DRAIN,
  KernelRequestType.PARK_STORAGE,
])

/** Host watches flush before the answer to `req`, so its caller sees every change made earlier. */
export function flushesHostWatchesBeforeReply(req: KernelWorkerRequest): boolean {
  if (WATCH_FLUSH_BARRIER_REQUESTS.has(req.type)) return true
  return req.type === KernelRequestType.OBJECT_CALL && req.method === ROOT_SYNC_METHOD
}

/** Requests a drain never joins: barriers, parked pipe I/O and the end of parked waits. */
export const UNJOINED_REQUESTS: ReadonlySet<KernelWorkerRequest["type"]> = new Set([
  KernelRequestType.TRANSFER_PIPE,
  KernelRequestType.DRAIN,
  KernelRequestType.DISPOSE,
  KernelRequestType.END_PARKED_WAITS,
  KernelRequestType.CANCEL_EXECUTABLE_REQUEST,
])

/** The requests `dispatchSpecRequest` answers. */
const SPEC_REQUESTS = [
  KernelRequestType.ROOT_OPEN,
  KernelRequestType.OBJECT_CALL,
  KernelRequestType.OBJECT_RELEASE,
  KernelRequestType.RECONCILE,
  KernelRequestType.MOUNT_ADD,
  KernelRequestType.MOUNT_BIND,
  KernelRequestType.MOUNT_REMOVE,
  KernelRequestType.VIEW_PORT,
] as const
export type SpecRequest = KernelRequestOf<(typeof SPEC_REQUESTS)[number]>
export const isSpecRequest = kernelRequestGuard(SPEC_REQUESTS)

/** Requests `dispatchRequest` answers itself before it routes to an owner. */
type PreflightRequest = KernelRequestOf<
  | typeof KernelRequestType.INIT
  | typeof KernelRequestType.DISPOSE
  | typeof KernelRequestType.END_PARKED_WAITS
  | typeof KernelRequestType.ANSWER_PAGE_REQUEST
  | typeof KernelRequestType.MOUNT_LIST
  | typeof KernelRequestType.DRAIN
>

/** Lanes, processes, files, executables, watches and socket paths: the host's own requests. */
export type HostRequest = Exclude<
  KernelWorkerRequest,
  | PreflightRequest
  | SpecRequest
  | SocketReservationRequest
  | SocketScopeRequest
  | SocketTransferRequest
>
