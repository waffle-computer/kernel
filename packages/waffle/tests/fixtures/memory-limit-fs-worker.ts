import { installVfsKernelWorker } from "../../vfs/worker/kernel-worker.js"
import { PROGRAM_LIMIT_LANES } from "./memory-limit-protocol.js"

const scope = self as unknown as {
  onmessage: ((event: MessageEvent) => void) | null
  postMessage(message: unknown, transfer?: Transferable[]): void
}

installVfsKernelWorker(scope, { maxLanes: PROGRAM_LIMIT_LANES })
