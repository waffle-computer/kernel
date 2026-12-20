import type { ObservedPreview1Bootstrap } from "../../browser/operations/protocol.js"
import {
  bootstrap,
  preview1Executor,
  type RuntimeWorkerHost,
  type RuntimeWorkerMessage,
  type RuntimeWorkerRequest,
} from "../../browser/worker.js"
import { WorkerMessageType } from "../../browser/worker/message-types.js"

// A guest Worker whose stack ends again while it reports that the guest ran out of stack.

const page = globalThis as unknown as RuntimeWorkerHost & {
  onmessage: (event: MessageEvent<RuntimeWorkerRequest | ObservedPreview1Bootstrap>) => void
}
const recurse = (): number => {
  const deeper = recurse()
  return deeper + 1
}
const host: RuntimeWorkerHost = {
  crossOriginIsolated: page.crossOriginIsolated,
  postMessage(message: RuntimeWorkerMessage, transfer?: Transferable[]) {
    if (message.type === WorkerMessageType.CLEANUP_ERROR) recurse()
    page.postMessage(message, transfer)
  },
}

page.onmessage = ({ data }) => {
  const request = Array.isArray(data) ? data[0] : data
  bootstrap(request, preview1Executor, host).catch((error: unknown) => {
    queueMicrotask(() => {
      throw error
    })
  })
}
