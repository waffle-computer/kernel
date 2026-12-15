import type { SocketKernelBridge } from "../../browser/net/socket-router.js"
import type { VfsWorkerHostClient } from "./host-client.js"
import type { SocketEpollRouterTarget } from "./socket-epoll-bridge.js"
import {
  KernelRequestType,
  type PeerCredentials,
  type PosixBoundSocketPath,
  type ReceivedTransfer,
} from "./protocol.js"

/** Wrap a `VfsWorkerHostClient` + readiness promise as the narrow `SocketKernelBridge`. */
export function createSocketKernelBridge(
  ready: Promise<void>,
  host: VfsWorkerHostClient,
  onKernelStopped: (listener: () => void) => () => boolean,
  reservations: import("../../memory/reservations.js").RuntimeReservations | undefined,
  bindSocketEpollRouter?: (router: SocketEpollRouterTarget | undefined) => void,
): SocketKernelBridge {
  const afterReady = async <T>(run: () => Promise<T>): Promise<T> => {
    await ready
    return run()
  }
  return {
    retainTransferFile: (params, closed) =>
      afterReady(() => host.retainTransferFile(params, closed)),
    closeReadFileHandle: (handle) => afterReady(() => host.closeReadFileHandle(handle)),
    createTransferPipe: () =>
      afterReady(async () => {
        const { createTransferPipe } = await import("./host/service-pipes.js")
        return createTransferPipe(host, reservations, onKernelStopped)
      }),
    transferPipe: (params) =>
      afterReady(() =>
        host.callKernel<Uint8Array | number>(
          { type: KernelRequestType.TRANSFER_PIPE, params },
          "data" in params ? [params.data.buffer] : undefined,
        ),
      ),
    cancelTransferPipe: (params) =>
      afterReady(() =>
        host.callKernel<void>({ type: KernelRequestType.CANCEL_TRANSFER_PIPE, params }),
      ),
    socketCredentials: (params) =>
      afterReady(() =>
        host.callKernel<PeerCredentials>({ type: KernelRequestType.SOCKET_CREDENTIALS, params }),
      ),
    openTransferFile: (params) =>
      afterReady(() =>
        host.callKernel<string>({ type: KernelRequestType.OPEN_TRANSFER_FILE, params }),
      ),
    createTransferMemfd: (params) =>
      afterReady(() =>
        host.callKernel<string>(
          { type: KernelRequestType.CREATE_TRANSFER_MEMFD, params },
          params.bytes.byteLength > 0 ? [params.bytes.buffer] : undefined,
        ),
      ),
    bindLocalSocket: (params) =>
      afterReady(() =>
        host.callKernel<PosixBoundSocketPath>({
          type: KernelRequestType.BIND_LOCAL_SOCKET,
          params,
        }),
      ),
    retainTransferFds: (params) =>
      afterReady(() =>
        host.callKernel<void>({ type: KernelRequestType.RETAIN_TRANSFER_FDS, params }),
      ),
    releaseTransferFds: (params) =>
      afterReady(() =>
        host.callKernel<void>({ type: KernelRequestType.RELEASE_TRANSFER_FDS, params }),
      ),
    installReceivedFds: (params) =>
      afterReady(() =>
        host.callKernel<ReceivedTransfer>({
          type: KernelRequestType.INSTALL_RECEIVED_FDS,
          params,
        }),
      ),
    cancelReceivedFds: (params) =>
      afterReady(() =>
        host.callKernel<void>({ type: KernelRequestType.CANCEL_RECEIVED_FDS, params }),
      ),
    readTransferFile: (params) =>
      afterReady(() =>
        host.callKernel<Uint8Array>({ type: KernelRequestType.READ_TRANSFER_FILE, params }),
      ),
    closeTransferHandle: (params) =>
      afterReady(() =>
        host.callKernel<void>({ type: KernelRequestType.CLOSE_TRANSFER_HANDLE, params }),
      ),
    getProcessContext: (contextKey) => afterReady(() => host.getProcessContext(contextKey)),
    installSocketFds: (params) => afterReady(() => host.installSocketFds(params)),
    reserveSocketSlot: (params) => afterReady(() => host.reserveSocketSlot(params)),
    commitSocketSlot: (params) => afterReady(() => host.commitSocketSlot(params)),
    cancelSocketSlot: (reservationId) => afterReady(() => host.cancelSocketSlot(reservationId)),
    cancelWorkerSocketReservations: (ownerToken) =>
      afterReady(() => host.cancelWorkerSocketReservations(ownerToken)),
    bindProcessSocketPath: (params) => afterReady(() => host.bindProcessSocketPath(params)),
    commitSocketPath: (rollbackId) => afterReady(() => host.commitSocketPath(rollbackId)),
    rollbackSocketPath: (rollbackId) => afterReady(() => host.rollbackSocketPath(rollbackId)),
    connectProcessSocketPath: (params) => afterReady(() => host.connectProcessSocketPath(params)),
    registerPinTable: (tableId, sab, drops) =>
      afterReady(() => host.registerPinTable(tableId, sab, drops)),
    unregisterPinTable: (tableId) => afterReady(() => host.unregisterPinTable(tableId)),
    onKernelStopped,
    // The kernel posts drop events for socket ends only.
    onSocketLastFdClosed: (listener) =>
      host.onLastFdClosed((drop, sequence) => listener(drop.endpointId, sequence)),
    onSocketLastRefDrop: (listener) =>
      host.onLastRefDrop((drop, sequence) => listener(drop.endpointId, sequence)),
    ...(bindSocketEpollRouter ? { bindSocketEpollRouter } : {}),
  }
}
