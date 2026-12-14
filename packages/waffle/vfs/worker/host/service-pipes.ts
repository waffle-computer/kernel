import {
  bytes,
  SharedMemoryAdmissionError,
  type RuntimeReservations,
} from "../../../memory/reservations.js"
import { PipeController } from "../../../proc/pipes.js"
import { Errno, VfsErrnoError } from "../../errno.js"
import { isAmbiguousWorkerSend, type VfsWorkerHostClient } from "../host-client.js"
import { KernelRequestType, type TransferPipe } from "../protocol.js"

const CONTROL = "control"
const FIXED = "fixed-buffer"

/** The page owns the controller until the last relay user (including forwarded ends) leaves. */
export async function createTransferPipe(
  host: VfsWorkerHostClient,
  reservations: RuntimeReservations | undefined,
  onStopped: (release: () => void) => () => boolean,
): Promise<TransferPipe> {
  if (!reservations)
    throw new VfsErrnoError(Errno.ENOTSUP, "Pipe allocations require runtime reservations")
  if (!host.accepting)
    throw host.failure ?? new VfsErrnoError(Errno.EBADF, "VFS Kernel Worker is disposed")
  const buffers: SharedArrayBuffer[] = []
  let controller: PipeController | undefined
  const refund = () => {
    controller?.dispose()
    for (const buffer of buffers) reservations.release(CONTROL, buffer)
  }
  let params
  try {
    controller = new PipeController({
      reopenable: false,
      relay: "manual",
      allocateShared(length) {
        const buffer = reservations.buffer(CONTROL, { kind: FIXED, length: bytes(length) })
        reservations.charge(CONTROL, buffer)?.defer()
        buffers.push(buffer)
        return buffer
      },
    })
    controller.startRelay()
    params = controller.sharedHandle()
  } catch (error) {
    refund()
    if (error instanceof SharedMemoryAdmissionError)
      throw new VfsErrnoError(Errno.ENOMEM, error.message)
    throw error
  }
  const pipeId = params.id
  let unsubscribe: (() => boolean) | undefined
  const release = () => {
    if (!host.servicePipes.delete(pipeId)) return
    unsubscribe?.()
    refund()
  }
  host.servicePipes.set(pipeId, release)
  unsubscribe = onStopped(release)
  try {
    return await host.callKernel<TransferPipe>({
      type: KernelRequestType.CREATE_TRANSFER_PIPE,
      params,
    })
  } catch (error) {
    // A lost worker may still have the mapping. Wait for its stop proof.
    if (!host.failure && !isAmbiguousWorkerSend(error)) release()
    throw error
  }
}
